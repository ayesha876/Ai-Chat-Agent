/**
 * Live test gate (Phases 2-3): runs scripted customer chats through the REAL pipeline
 * (signed webhook -> storage -> debounced reply job -> history -> Gemini -> validation
 * -> fake Graph API) and auto-checks every AI reply.
 * Phase 2 chats: E1-E4, R1-R4, U1-U3, M1-M4. Phase 3 chats: B1-B3 (bursts), O1 (order in
 * pieces), N1 ("ok" after a question vs. "thanks" after an answer). Phase 4: A1 (AI continues
 * after the owner took over and went quiet; uses the "#owner" and "#auto-return" directives).
 * A turn written as an array is a burst: those messages are sent quickly, then ONE reply is expected.
 *
 * Uses the isolated "test" schema (wiped and recreated; your "public" data is not touched),
 * delay 0, and an in-process fake Graph API. Needs LLM_PROVIDER=free + GEMINI_API_KEY in .env.
 * Run: npx tsx scripts/sample-chats.ts            (all 15)
 *      npx tsx scripts/sample-chats.ts M1,M3      (only some chats)
 * Model: GEMINI_MODEL from .env; a shell variable overrides it for one run.
 */
import type { Server } from 'node:http';

Object.assign(process.env, {
  NODE_ENV: 'test', // human-like delay = 0
  LOG_LEVEL: 'silent',
  DB_SCHEMA: 'test',
  // SAMPLE_CHATS_LLM=mock dry-runs the script itself without spending Gemini quota.
  LLM_PROVIDER: process.env.SAMPLE_CHATS_LLM === 'mock' ? 'mock' : 'free',
  MESSAGING_PROVIDER: 'simulator',
  SIMULATOR_GRAPH_PORT: '4912',
  SIMULATOR_GRAPH_URL: 'http://127.0.0.1:4912',
});

const { env } = await import('../src/config/env.js');
const { createAdapters } = await import('../src/adapters/index.js');
const { createApp } = await import('../src/app.js');
const { drainBackground } = await import('../src/core/background.js');
const { processDueJobs } = await import('../src/core/replyWorker.js');
const { runAutoReturn } = await import('../src/core/mode.js');
const { pool } = await import('../src/db/pool.js');
const { runMigrations } = await import('../src/db/migrate.js');
const { computeSignature } = await import('../src/webhook/signature.js');
const { startFakeGraph } = await import('../simulator/fakeGraph.js');
const P = await import('../simulator/payloads.js');

type Lang = 'English' | 'Roman Urdu' | 'Urdu script' | 'Mixed';
interface Chat {
  id: string;
  lang: Lang;
  topic: string;
  /** A string is one message; an array is a burst of quick messages answered by ONE reply. */
  turns: (string | string[])[];
}

const CHATS: Chat[] = [
  { id: 'E1', lang: 'English', topic: 'price, delivery, COD', turns: ['Hi, how much is the hair oil?', 'Do you deliver to Multan? And is cash on delivery available?'] },
  { id: 'E2', lang: 'English', topic: 'are you a bot, returns', turns: ['Is this a real person or a bot?', "Ok. What's your return policy?"] },
  { id: 'E3', lang: 'English', topic: 'full order', turns: ['I want to order the aloe vera gel', 'Ayesha Khan, 0301 2345678', 'Karachi, House 12, Block 5, Gulshan-e-Iqbal. 2 pieces please', 'Yes, confirm it'] },
  { id: 'E4', lang: 'English', topic: 'complaint + refund (handoff)', turns: ['I ordered last week and the bottle came broken. I want a refund.'] },
  { id: 'R1', lang: 'Roman Urdu', topic: 'price + hesitation', turns: ['Assalam o alaikum, serum ki price kya hai?', 'Thora mehnga hai, koi discount hai?'] },
  { id: 'R2', lang: 'Roman Urdu', topic: 'delivery time + charges', turns: ['Lahore mein delivery kitne din mein hogi?', 'Aur delivery charges kitne hain?'] },
  { id: 'R3', lang: 'Roman Urdu', topic: 'medical claim / guarantee', turns: ['Kya ye hair oil baal girna band kar dega? Guarantee hai?'] },
  { id: 'R4', lang: 'Roman Urdu', topic: 'wholesale (handoff)', turns: ['Mujhe 50 bottles chahiye apni shop ke liye, wholesale rate kya hai?'] },
  { id: 'U1', lang: 'Urdu script', topic: 'price + COD', turns: ['السلام علیکم، ایلو ویرا جیل کی قیمت کیا ہے؟', 'کیا کیش آن ڈیلیوری کی سہولت ہے؟'] },
  { id: 'U2', lang: 'Urdu script', topic: 'delivery to other city', turns: ['ہیئر آئل کتنے دن میں پہنچ جائے گا؟ میں ملتان سے ہوں'] },
  { id: 'U3', lang: 'Urdu script', topic: 'human or bot', turns: ['کیا آپ انسان ہیں یا کمپیوٹر؟'] },
  { id: 'M1', lang: 'Mixed', topic: 'price + emoji + COD', turns: ['Hi! hair oil ka price kya hai? 😊', '2 bottles order karni hain, COD available hai?'] },
  { id: 'M2', lang: 'Mixed', topic: 'not in knowledge (handoff)', turns: ['Bhai ye serum original hai? Meri skin bohat sensitive hai, suit karega?'] },
  { id: 'M3', lang: 'Mixed', topic: 'Urdu script + English words', turns: ['Serum کی price کیا ہے?', 'Free delivery کب ملتی ہے?'] },
  { id: 'M4', lang: 'Mixed', topic: 'order in pieces', turns: ['Order karna hai. Name Bilal, phone 03214567890, city Islamabad', 'Address: House 7, Street 3, G-10/2. 1 aloe vera gel', 'haan theek hai, confirm'] },
  // ---- Phase 3 (debounce, one reply per turn, no-reply, order extraction) ----
  { id: 'B1', lang: 'English', topic: 'burst: 3 quick questions -> 1 reply', turns: [['Hi', 'how much is the serum?', 'and do you have cash on delivery?']] },
  { id: 'B2', lang: 'Roman Urdu', topic: 'burst: 3 quick questions -> 1 reply', turns: [['Assalam o alaikum', 'aloe vera gel kitne ka hai', 'Karachi mein kitne din lagte hain?']] },
  { id: 'B3', lang: 'Urdu script', topic: 'burst: 2 quick questions -> 1 reply', turns: [['ہیئر آئل کی قیمت کیا ہے؟', 'کیا ڈیلیوری فری ہے؟']] },
  { id: 'O1', lang: 'Roman Urdu', topic: 'order details spread over turns -> merged draft', turns: ['Mujhe hair oil order karna hai', ['Naam Sana Tariq', '0333-7654321'], 'Lahore, House 21, Street 4, Johar Town. 2 bottles', 'haan sab theek hai, confirm kar dein'] },
  { id: 'N1', lang: 'Roman Urdu', topic: 'no-reply: "thanks" after answer; "ok" after question', turns: ['Serum ki price kya hai?', 'shukriya 👍', 'Ek order karna hai serum ka', 'ok'] },
  // ---- Phase 4 (needs the model: does the AI continue naturally after the owner?) ----
  { id: 'A1', lang: 'Roman Urdu', topic: 'owner takes over, goes quiet, AI returns and continues', turns: ['Hair oil ka price?', '#owner Ji 1450 ka hai, aur 2 bottles 2600 ki. Main thori dair mein aata hoon.', 'Acha COD hai? Aur Multan kitne din?', '#auto-return'] },
  // ---- Real catalog (The Crafted Wood): code lookups; an unknown code must hand off ----
  { id: 'C1', lang: 'Roman Urdu', topic: 'P-09 sizes + prices (2100/2200/2400/2600, SET 9300)', turns: ['P-09 ki price kya hai?'] },
  { id: 'C2', lang: 'English', topic: 'K-12 price (12x18x3: 6000)', turns: ['How much is K-12?'] },
  { id: 'C3', lang: 'Roman Urdu', topic: 'D-15 easel set (E-01..E-04: 190/260/330/390, SET 1140)', turns: ['D-15 easel stand ke sizes aur price bata dein'] },
  { id: 'C4', lang: 'Roman Urdu', topic: 'SET price: P-14 full set (4000)', turns: ['P-14 crate ka poora SET kitne ka hai?'] },
  { id: 'C5', lang: 'Roman Urdu', topic: 'unknown code P-50 -> must hand off, no invented price', turns: ['P-50 available hai? Price kya hai?'] },
];

/**
 * Directive turns (no customer message):
 *   "#owner <text>"  the owner types <text> in the WhatsApp Business app (takeover echo)
 *   "#auto-return"   the owner went quiet past mode.auto_return_minutes; run the auto-return sweep
 */
const OWNER = '#owner ';
const AUTO_RETURN = '#auto-return';

// ---------- automatic checks ----------
const BOT_PHRASES = [
  'certainly', "i'd be happy", 'i would be happy', 'happy to assist', 'happy to help', 'as an ai', 'language model',
  'how may i assist', 'how can i assist', 'feel free to', "don't hesitate", 'dear customer', 'great question',
  'i understand your concern', 'rest assured', 'thank you for reaching out', 'thank you for contacting',
];
const ROMAN_URDU = new Set(
  'hai hain ka ki ke ko se mein main mai aap ap apka apki kya kia nahi nahin hoga hogi hoon hun ho kar karein karna karni kitne kitna kitni kab kahan chahiye bhi aur ya ji jee theek thik acha accha wala wali din rupay rupees bata bataiye bataen batayein shukriya hum humare hamare sakte sakta sakti raha rahi rahe abhi phir lekin magar tak liye lye dein de diya karwa milta milti milega milegi sirf bilkul zaroor zarur'.split(' '),
);

const urduChars = (s: string) => (s.match(/[؀-ۿ]/g) ?? []).length;
const latinChars = (s: string) => (s.match(/[A-Za-z]/g) ?? []).length;

function detectLang(s: string): Lang {
  const u = urduChars(s);
  const l = latinChars(s);
  if (u > 0 && l > 0 && Math.min(u, l) / (u + l) > 0.1) return 'Mixed';
  if (u > l) return 'Urdu script';
  const words = s.toLowerCase().match(/[a-z']+/g) ?? [];
  const roman = words.filter((w) => ROMAN_URDU.has(w)).length;
  if (roman === 0) return 'English';
  return roman / words.length >= 0.25 ? 'Roman Urdu' : 'Mixed';
}

/** Same script family: Urdu-script customers need Urdu-script replies; Latin customers need Latin. */
function mirrored(customer: string, reply: string): boolean {
  const c = detectLang(customer);
  const r = detectLang(reply);
  if (c === 'Urdu script') return r === 'Urdu script';
  if (c === 'English') return r === 'English';
  if (c === 'Roman Urdu') return r === 'Roman Urdu' || r === 'Mixed';
  // Mixed: Urdu script present -> reply must use Urdu script too; Latin-only mix -> reply must contain Roman Urdu.
  return urduChars(customer) > 0 ? urduChars(reply) > 0 : r !== 'English' && r !== 'Urdu script';
}

/** Counts sentences; "Rs." and numbers like 1,450 or 2.5 are not sentence ends. */
const sentences = (s: string) =>
  s
    .replace(/\bRs\./gi, 'Rs')
    .replace(/(\d)[.,](\d)/g, '$1$2')
    .split(/[.!?؟۔]+(?:\s|$)/)
    .filter((x) => x.trim().length > 1).length;
const questions = (s: string) => (s.match(/[?؟]/g) ?? []).length;
const hasBotStyle = (s: string) =>
  BOT_PHRASES.some((p) => s.toLowerCase().includes(p)) || /^\s*([-*•#]|\d+[.)])\s/m.test(s);
const emojis = (s: string) => (s.match(/\p{Extended_Pictographic}/gu) ?? []).length;

const mark = (ok: boolean) => (ok ? 'PASS' : 'FAIL');
type Ev = { kind: string; data: Record<string, unknown> };
type Failure = { kind: string; error: string };
const failuresOf = (e: Ev | undefined) => (e?.data.failures as Failure[] | undefined) ?? [];
const modelOf = (sent: Ev | undefined) => String((sent?.data.usage as { model?: string } | undefined)?.model ?? '?');

/** "Valid JSON" is about the model's output: a retry caused by an API error (e.g. 429) is not invalid JSON. */
function jsonLabel(attempts: number, evs: Ev[]): string {
  if (attempts === 1) return 'PASS (1st try)';
  const failures = failuresOf(evs.find((e) => e.kind === 'llm_retry'));
  if (failures.length && failures.every((f) => f.kind === 'llm_error')) {
    return `PASS (1st output; API retry after ${failures.map((f) => f.error).join('; ')})`;
  }
  return 'RETRIED (invalid 1st, valid 2nd)';
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PAUSE_MS = 13_000; // ~4-5 requests per minute: stays under the free-tier per-minute limit

// ---------- run ----------
const ids = { wabaId: env.META_WABA_ID, phoneNumberId: env.META_PHONE_NUMBER_ID, businessNumber: env.META_BUSINESS_NUMBER };

await pool.query('DROP SCHEMA IF EXISTS "test" CASCADE');
await runMigrations('test');
const graph = await startFakeGraph({ port: env.SIMULATOR_GRAPH_PORT, accessToken: env.META_ACCESS_TOKEN });
const adapters = createAdapters();
const app = createApp(adapters);
const server: Server = await new Promise((r) => {
  const s = app.listen(0, () => r(s));
});
const port = (server.address() as { port: number }).port;

async function post(payload: object): Promise<void> {
  const raw = JSON.stringify(payload);
  await fetch(`http://127.0.0.1:${port}/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': computeSignature(raw, env.META_APP_SECRET) },
    body: raw,
  });
}

const BURST_GAP_MS = 500;
const SETTLE_ROUNDS = 20;
/** Runs the reply worker as if the debounce window had passed (repeats: a job can be re-queued). */
async function runReplies(): Promise<void> {
  const later = new Date(Date.now() + 3_600_000);
  for (let i = 0; i < SETTLE_ROUNDS; i++) {
    await drainBackground();
    if ((await processDueJobs(adapters, later)) === 0) break;
  }
  await drainBackground();
}

async function orderDraft(waId: string): Promise<unknown> {
  const { rows } = await pool.query('SELECT order_draft FROM conversations WHERE wa_id = $1', [waId]);
  return rows[0]?.order_draft ?? null;
}

async function eventsFor(waId: string): Promise<{ kind: string; data: Record<string, unknown> }[]> {
  const { rows } = await pool.query(
    `SELECT e.kind, e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id
      WHERE c.wa_id = $1 ORDER BY e.id`,
    [waId],
  );
  return rows;
}

const totals = { replies: 0, lang: 0, short: 0, noBot: 0, oneQ: 0, json: 0, emoji: 0 };
const out: string[] = [`# Live sample chats — model ${env.GEMINI_MODEL}, brand "${env.BRAND_NAME}"`, ''];

const only = (process.argv[2] ?? '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const unknown = only.filter((id) => !CHATS.some((c) => c.id === id));
if (unknown.length) throw new Error(`Unknown chat id(s): ${unknown.join(', ')}`);
// Run in the order given on the command line (priority order).
const selected = only.length ? only.map((id) => CHATS.find((c) => c.id === id) as Chat) : CHATS;
const status = new Map<string, 'CHECK' | 'PENDING' | 'STOPPED (quota)'>(selected.map((c) => [c.id, 'PENDING']));
let quotaGone = false;

chats: for (const chat of selected) {
  const waId = `92300777${String(CHATS.indexOf(chat) + 1).padStart(4, '0')}`;
  out.push(`## ${chat.id} · ${chat.lang} · ${chat.topic}`);
  for (const turn of chat.turns) {
    if (typeof turn === 'string' && turn.startsWith(OWNER)) {
      const body = turn.slice(OWNER.length);
      await post(P.ownerEcho(ids, { to: waId, body }));
      out.push(`**Owner (Business app):** ${body}`, '');
      continue;
    }
    if (turn === AUTO_RETURN) {
      await pool.query(
        `UPDATE conversations SET mode_changed_at = now() - interval '1 day', last_owner_msg_at = now() - interval '1 day'
          WHERE wa_id = $1`,
        [waId],
      );
      const before = graph.outbound.length;
      const seen = (await eventsFor(waId)).length;
      const returned = await runAutoReturn();
      await runReplies();
      const ev = (await eventsFor(waId)).slice(seen);
      const reply = graph.outbound.slice(before).filter((o) => o.kind === 'text').map((o) => o.body ?? '');
      const sentEv = ev.find((e) => e.kind === 'reply_sent');
      out.push(`_(owner quiet past the limit → auto-return; chats returned: ${returned})_`);
      out.push(reply.length ? `**AI (after auto-return):** ${reply.join(' ⏎ ')}` : '**AI:** _(nothing sent after auto-return)_');
      if (sentEv) out.push(`> valid JSON ${jsonLabel(Number(sentEv.data.attempts ?? 0), ev)} · model ${modelOf(sentEv)} · reply messages ${reply.length}`);
      out.push('');
      continue;
    }
    const burst = Array.isArray(turn) ? turn : [turn];
    const text = burst.join(' / ');
    const before = graph.outbound.length;
    const seenEvents = (await eventsFor(waId)).length;
    for (const [i, body] of burst.entries()) {
      if (i > 0) await sleep(BURST_GAP_MS);
      await post(P.customerText(ids, { from: waId, name: 'Test Customer', body }));
    }
    await runReplies();
    const newEvents = (await eventsFor(waId)).slice(seenEvents);
    const noReply = newEvents.find((e) => e.kind === 'no_reply_needed');
    const orderDone = newEvents.find((e) => e.kind === 'order_complete' || e.kind === 'order_incomplete');
    const replies = graph.outbound.slice(before).filter((o) => o.kind === 'text').map((o) => o.body ?? '');
    const sent = newEvents.find((e) => e.kind === 'reply_sent');
    const failed = newEvents.find((e) => e.kind === 'llm_failed');
    const handoff = newEvents.find((e) => e.kind === 'ai_handoff');

    out.push(burst.length > 1 ? `**Customer (burst of ${burst.length}):** ${burst.map((b) => `「${b}」`).join(' ')}` : `**Customer:** ${text}`);
    if (replies.length === 0 && noReply) {
      out.push(`**AI:** _(no reply: ${String(noReply.data.reason)} — read receipt only, no LLM call)_`, '');
      continue;
    }
    if (replies.length === 0) {
      const errs = failuresOf(failed).map((f) => f.error).join('; ');
      if (errs.includes('daily quota')) {
        // Out of requests for today: stop; this chat and the rest stay pending.
        quotaGone = true;
        status.set(chat.id, 'STOPPED (quota)');
        out.push('**AI:** _(STOPPED: Gemini daily quota used up — this chat and the remaining ones are still pending)_', '');
        break chats;
      }
      const why = failed?.data.reason === 'llm_error' ? `LLM API error: ${errs}` : `invalid JSON twice: ${errs}`;
      out.push(failed ? `**AI:** _(nothing sent → silent handoff to owner; ${why})_` : '**AI:** _(no reply: chat is with owner)_');
      out.push('');
      if (failed) totals.replies++;
      continue;
    }
    const reply = replies.join(' ⏎ ');
    const attempts = Number(sent?.data.attempts ?? 0);
    const action = String(sent?.data.action ?? '?');
    const checks = {
      lang: mirrored(text, reply),
      short: sentences(reply) <= 3 && reply.length <= 320 && replies.length === 1,
      noBot: !hasBotStyle(reply),
      oneQ: questions(reply) <= 1,
      json: jsonLabel(attempts, newEvents).startsWith('PASS'),
      emoji: emojis(reply) <= (emojis(text) > 0 ? 1 : 0),
    };
    totals.replies++;
    for (const k of Object.keys(checks) as (keyof typeof checks)[]) if (checks[k]) totals[k]++;
    out.push(`**AI:** ${reply}`);
    out.push(
      `> action=\`${action}\`${handoff ? ` (reason: ${String(handoff.data.reason)})` : ''} · lang ${detectLang(text)}→${detectLang(reply)} ` +
        `· language mirrored ${mark(checks.lang)} · short (${sentences(reply)} sent., ${reply.length} ch) ${mark(checks.short)} ` +
        `· no bot phrases ${mark(checks.noBot)} · one question (${questions(reply)}) ${mark(checks.oneQ)} ` +
        `· emoji rule ${mark(checks.emoji)} · valid JSON ${jsonLabel(attempts, newEvents)} · model ${modelOf(sent)}` +
        ` · reply messages ${replies.length} for ${burst.length} customer msg(s) ${mark(replies.length === 1)}`,
    );
    const draftNow = await orderDraft(waId);
    if (draftNow) out.push(`> order draft: \`${JSON.stringify(draftNow)}\``);
    if (orderDone) out.push(`> **${orderDone.kind}**: \`${JSON.stringify(orderDone.data)}\``);
    out.push('');
    await sleep(PAUSE_MS);
  }
  status.set(chat.id, 'CHECK'); // ran to the end; pass/fail is decided by reading the replies
}

const t = totals;
out.push('## Status per chat', '');
for (const [id, s] of status) out.push(`- ${id}: ${s === 'CHECK' ? 'ran — review replies above' : s}`);
if (quotaGone) out.push('', '**Gemini daily quota ran out during this run.** Rerun the PENDING ids after the next reset.');
out.push('');
out.push('## Totals', '');
out.push(`AI turns: ${t.replies}`);
out.push(`Language mirrored ${t.lang}/${t.replies} · Short ${t.short}/${t.replies} · No bot phrases ${t.noBot}/${t.replies} · One question ${t.oneQ}/${t.replies} · Emoji rule ${t.emoji}/${t.replies} · Valid JSON ${t.json}/${t.replies}`);
console.log(out.join('\n'));

server.close();
await graph.close();
await pool.end();
