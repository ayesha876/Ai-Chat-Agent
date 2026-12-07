/**
 * Local WhatsApp simulator (interactive terminal).
 *  - Sends signed, Meta-format webhooks to our server (customer, ads, media, owner echo, admin, history).
 *  - Runs a fake Graph API that prints the bot's outgoing messages and sends back status webhooks.
 * Start the server first (npm run dev), then: npm run sim
 */
import { stdin as input, stdout as output } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { env } from '../src/config/env.js';
import { computeSignature } from '../src/webhook/signature.js';
import { type OutboundRecord, startFakeGraph } from './fakeGraph.js';
import * as P from './payloads.js';

const ids: P.BusinessIds = {
  wabaId: env.META_WABA_ID,
  phoneNumberId: env.META_PHONE_NUMBER_ID,
  businessNumber: env.META_BUSINESS_NUMBER,
};

const c = {
  bot: (s: string) => `\x1b[32m${s}\x1b[0m`,
  owner: (s: string) => `\x1b[35m${s}\x1b[0m`,
  info: (s: string) => `\x1b[90m${s}\x1b[0m`,
  warn: (s: string) => `\x1b[33m${s}\x1b[0m`,
};

const state = { customer: '923001234567', name: 'Ali Test', lastRawBody: '' };

const HELP = `
Commands (current customer is used unless noted):
  text <msg>                 customer sends a text
  burst <m1> | <m2> | <m3>   customer sends several texts quickly
  voice | audio              customer sends a voice note / audio file
  image [caption]            customer sends an image
  video [caption]            customer sends a video
  ad fb <msg>                first message from a Facebook Click-to-WhatsApp ad
  ad ig <msg>                first message from an Instagram Click-to-WhatsApp ad
  tiktok <msg>               message from a TikTok ad (no referral, like real TikTok traffic)
  echo <msg>                 OWNER types <msg> in the WhatsApp Business app to this customer
  admin <msg>                message from OWNER_ADMIN_NUMBER (admin command)
  group <msg>                customer sends <msg> inside a WhatsApp group (bot must stay silent)
  contacts                   sync a fake contact list from the owner's phone (Ammi, Rafiq Supplier, TCS Rider)
  contact add <number> [name]   owner saves a contact on the phone
  contact remove <number>       owner deletes a contact
  history                    send a sample history sync chunk
  history-declined           owner declined history sharing
  fail-window                Meta reports the next AI message as failed: 24h window closed (131047)
  dup                        resend the last webhook exactly (Meta retry / dedupe test)
  badsig <msg>               send a text with a wrong signature (must be rejected)
  as <number> [name]         switch current customer (digits, e.g. 923009998877)
  who                        show current customer
  help | quit
`;

async function postWebhook(rawBody: string, signature = computeSignature(rawBody, env.META_APP_SECRET)): Promise<void> {
  try {
    const res = await fetch(env.SIMULATOR_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature },
      body: rawBody,
    });
    console.log(c.info(`  -> webhook ${res.status}`));
  } catch (err) {
    console.log(c.warn(`  -> could not reach server at ${env.SIMULATOR_WEBHOOK_URL}: ${(err as Error).message}`));
  }
}

async function send(payload: object): Promise<void> {
  state.lastRawBody = JSON.stringify(payload);
  await postWebhook(state.lastRawBody);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Customers who came from an ad: when Meta's free entry point window ends (opened by our first reply). */
const freeAdWindowUntil = new Map<string, Date | null>();
const FREE_AD_WINDOW_MS = 72 * 3_600_000;

/**
 * Meta's per-message pricing (Phase 7): replies in an ad chat are free entry point messages
 * (with the window's expiry); every other reply is a free customer service message. The
 * simulator does not model the 1,000/month free tier (use `fail-window` for the 24h error).
 */
function pricingFor(to: string): { pricing: P.PricingInput; conversation?: P.ConversationInput } {
  if (freeAdWindowUntil.has(to)) {
    const until = freeAdWindowUntil.get(to) ?? new Date(Date.now() + FREE_AD_WINDOW_MS);
    freeAdWindowUntil.set(to, until);
    if (until.getTime() > Date.now()) {
      return {
        pricing: { billable: false, pricing_model: 'PMP', category: 'referral_conversion', type: 'free_entry_point' },
        conversation: { id: `conv-${to}`, expiresAt: until, originType: 'referral_conversion' },
      };
    }
  }
  return { pricing: { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service' } };
}

/** Next AI message gets Meta's async 131047 "24h window closed" failure instead of delivered/read. */
let failNextWithWindowClosed = false;

/** After the bot sends a message, play Meta's status lifecycle back to the server. */
async function playStatuses(rec: OutboundRecord): Promise<void> {
  if (!rec.wamid || !rec.to) return;
  const { pricing, conversation } = pricingFor(rec.to);
  if (failNextWithWindowClosed && rec.to !== env.OWNER_ADMIN_NUMBER) {
    failNextWithWindowClosed = false;
    await sleep(300);
    await postWebhook(JSON.stringify(P.statusUpdate(ids, { wamid: rec.wamid, status: 'failed', recipient: rec.to, errorCode: 131047 })));
    return;
  }
  for (const status of ['sent', 'delivered', 'read'] as const) {
    await sleep(300);
    const sent = status === 'sent';
    const body = JSON.stringify(
      P.statusUpdate(ids, {
        wamid: rec.wamid,
        status,
        recipient: rec.to,
        pricing,
        ...(sent && conversation ? { conversation } : {}),
      }),
    );
    await postWebhook(body);
  }
}

function onOutbound(rec: OutboundRecord): void {
  if (rec.kind === 'read_typing') {
    console.log(c.info('  (bot marked message as read + typing...)'));
    return;
  }
  if (rec.kind === 'read') {
    console.log(c.info('  (bot marked message as read, no reply needed)'));
    return;
  }
  console.log(c.bot(`\n  BOT -> ${rec.to}: ${rec.body ?? JSON.stringify(rec.payload)}`));
  void playStatuses(rec);
}

async function handle(line: string): Promise<boolean> {
  const [cmd = '', ...restParts] = line.trim().split(' ');
  const rest = restParts.join(' ').trim();
  const from = state.customer;
  const name = state.name;

  switch (cmd.toLowerCase()) {
    case '':
      return true;
    case 'help':
      console.log(HELP);
      return true;
    case 'quit':
    case 'exit':
      return false;
    case 'who':
      console.log(c.info(`  current customer: ${state.name} (${state.customer})`));
      return true;
    case 'as': {
      const [num, ...nameParts] = restParts;
      if (!num || !/^\d{8,15}$/.test(num)) {
        console.log(c.warn('  usage: as <digits> [name]'));
        return true;
      }
      state.customer = num;
      state.name = nameParts.join(' ') || 'Test Customer';
      console.log(c.info(`  now chatting as ${state.name} (${state.customer})`));
      return true;
    }
    case 'text':
      await send(P.customerText(ids, { from, name, body: rest || 'Hi' }));
      return true;
    case 'group':
      await send(P.customerText(ids, { from, name, body: rest || 'Hi sab', groupId: 'Y2FwaV9ncm91cDoxMjM0NTY3ODk' }));
      return true;
    case 'contacts':
      await send(P.contactSync(ids, P.FAKE_CONTACTS.map((x) => ({ ...x, action: 'add' as const }))));
      console.log(c.info(`  synced: ${P.FAKE_CONTACTS.map((x) => `${x.name} ${x.phone}`).join(', ')}`));
      return true;
    case 'contact': {
      const [action, num, ...nameParts] = restParts;
      if ((action !== 'add' && action !== 'remove') || !num || !/^\d{8,15}$/.test(num)) {
        console.log(c.warn('  usage: contact add <digits> [name] | contact remove <digits>'));
        return true;
      }
      await send(P.contactSync(ids, [{ phone: num, action, name: nameParts.join(' ') || 'Contact' }]));
      return true;
    }
    case 'burst':
      for (const part of rest.split('|').map((s) => s.trim()).filter(Boolean)) {
        await send(P.customerText(ids, { from, name, body: part }));
        await sleep(400);
      }
      return true;
    case 'voice':
      await send(P.customerMedia(ids, { from, name, kind: 'audio', voice: true }));
      return true;
    case 'audio':
      await send(P.customerMedia(ids, { from, name, kind: 'audio', voice: false }));
      return true;
    case 'image':
    case 'video':
      await send(P.customerMedia(ids, { from, name, kind: cmd.toLowerCase() as P.MediaKind, caption: rest || undefined }));
      return true;
    case 'ad': {
      const [platform, ...msg] = restParts;
      if (platform !== 'fb' && platform !== 'ig') {
        console.log(c.warn('  usage: ad fb <msg>  |  ad ig <msg>'));
        return true;
      }
      const referral = platform === 'fb' ? P.fbAdReferral() : P.igAdReferral();
      if (!freeAdWindowUntil.has(from)) freeAdWindowUntil.set(from, null); // opens on our first reply
      await send(P.customerText(ids, { from, name, body: msg.join(' ') || 'Can I get more info about this?', referral }));
      return true;
    }
    case 'tiktok':
      // TikTok click-to-WhatsApp sends a normal message with a prefilled text and NO referral object.
      await send(P.customerText(ids, { from, name, body: rest || 'Hi, I saw your ad on TikTok' }));
      return true;
    case 'echo':
      console.log(c.owner(`  OWNER (Business app) -> ${from}: ${rest}`));
      await send(P.ownerEcho(ids, { to: from, body: rest || 'Ji, main dekh raha hoon.' }));
      return true;
    case 'admin':
      await send(P.customerText(ids, { from: env.OWNER_ADMIN_NUMBER, name: 'Owner', body: rest || 'status' }));
      return true;
    case 'history':
      await send(
        P.historySync(ids, [
          {
            customer: from,
            messages: [
              { fromCustomer: true, body: 'Assalam o alaikum, price kya hai?' },
              { fromCustomer: false, body: 'Walaikum salam! 2500 rupees.' },
            ],
          },
        ]),
      );
      return true;
    case 'history-declined':
      await send(P.historyDeclined(ids));
      return true;
    case 'fail-window':
      failNextWithWindowClosed = true;
      console.log(c.info('  next AI message will fail with 131047 (24h window closed)'));
      return true;
    case 'dup':
      if (!state.lastRawBody) console.log(c.warn('  nothing sent yet'));
      else await postWebhook(state.lastRawBody);
      return true;
    case 'badsig':
      await postWebhook(JSON.stringify(P.customerText(ids, { from, name, body: rest || 'tampered' })), 'sha256=deadbeef');
      return true;
    default:
      console.log(c.warn(`  unknown command "${cmd}". Type help.`));
      return true;
  }
}

async function main(): Promise<void> {
  const graph = await startFakeGraph({
    port: env.SIMULATOR_GRAPH_PORT,
    accessToken: env.META_ACCESS_TOKEN,
    onOutbound,
  });
  console.log(c.info(`Fake Graph API on :${env.SIMULATOR_GRAPH_PORT}  |  webhooks -> ${env.SIMULATOR_WEBHOOK_URL}`));
  console.log(HELP);

  const rl = createInterface({ input, output });
  try {
    for (;;) {
      const line = await rl.question(`${state.name}> `);
      if (!(await handle(line))) break;
    }
  } finally {
    rl.close();
    await graph.close();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
