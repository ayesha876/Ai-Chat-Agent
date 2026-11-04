/**
 * Phase 2 test gate: runs 15 scripted customer chats through the REAL pipeline
 * (signed webhook -> storage -> history -> Gemini -> validation -> fake Graph API)
 * and auto-checks every AI reply.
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
  LLM_PROVIDER: 'free',
  MESSAGING_PROVIDER: 'simulator',
  SIMULATOR_GRAPH_PORT: '4912',
  SIMULATOR_GRAPH_URL: 'http://127.0.0.1:4912',
});

const { env } = await import('../src/config/env.js');
const { createAdapters } = await import('../src/adapters/index.js');
const { createApp } = await import('../src/app.js');
const { drainBackground } = await import('../src/core/background.js');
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
  turns: string[];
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
];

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
const PAUSE_MS = 4000; // stay under the free-tier requests-per-minute limit

// ---------- run ----------
const ids = { wabaId: env.META_WABA_ID, phoneNumberId: env.META_PHONE_NUMBER_ID, businessNumber: env.META_BUSINESS_NUMBER };

await pool.query('DROP SCHEMA IF EXISTS "test" CASCADE');
await runMigrations('test');
const graph = await startFakeGraph({ port: env.SIMULATOR_GRAPH_PORT, accessToken: env.META_ACCESS_TOKEN });
const app = createApp(createAdapters());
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
  await drainBackground();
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
const out: string[] = [`# Phase 2 sample chats — model ${env.GEMINI_MODEL}, brand "${env.BRAND_NAME}"`, ''];

const only = (process.argv[2] ?? '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const selected = only.length ? CHATS.filter((c) => only.includes(c.id)) : CHATS;

for (const chat of selected) {
  const waId = `92300777${String(CHATS.indexOf(chat) + 1).padStart(4, '0')}`;
  out.push(`## ${chat.id} · ${chat.lang} · ${chat.topic}`);
  for (const text of chat.turns) {
    const before = graph.outbound.length;
    const seenEvents = (await eventsFor(waId)).length;
    await post(P.customerText(ids, { from: waId, name: 'Test Customer', body: text }));
    const newEvents = (await eventsFor(waId)).slice(seenEvents);
    const replies = graph.outbound.slice(before).filter((o) => o.kind === 'text').map((o) => o.body ?? '');
    const sent = newEvents.find((e) => e.kind === 'reply_sent');
    const failed = newEvents.find((e) => e.kind === 'llm_failed');
    const handoff = newEvents.find((e) => e.kind === 'ai_handoff');

    out.push(`**Customer:** ${text}`);
    if (replies.length === 0) {
      const errs = failuresOf(failed).map((f) => f.error).join('; ');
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
        `· emoji rule ${mark(checks.emoji)} · valid JSON ${jsonLabel(attempts, newEvents)} · model ${modelOf(sent)}`,
    );
    out.push('');
    await sleep(PAUSE_MS);
  }
}

const t = totals;
out.push('## Totals', '');
out.push(`AI turns: ${t.replies}`);
out.push(`Language mirrored ${t.lang}/${t.replies} · Short ${t.short}/${t.replies} · No bot phrases ${t.noBot}/${t.replies} · One question ${t.oneQ}/${t.replies} · Emoji rule ${t.emoji}/${t.replies} · Valid JSON ${t.json}/${t.replies}`);
console.log(out.join('\n'));

server.close();
await graph.close();
await pool.end();
