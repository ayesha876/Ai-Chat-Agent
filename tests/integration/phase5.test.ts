/**
 * Phase 5 against the real DB ("test" schema), no Gemini: owner admin commands sent from
 * OWNER_ADMIN_NUMBER. Each command gets exactly one reply to the owner and nothing reaches
 * a customer or the AI.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { rules } from '../../src/config/rules.js';
import { HELP_TEXT, UNKNOWN_REPLY } from '../../src/core/adminCommands.js';
import { drainBackground } from '../../src/core/background.js';
import { runAutoReturn } from '../../src/core/mode.js';
import { processDueJobs } from '../../src/core/replyWorker.js';
import { pool } from '../../src/db/pool.js';
import * as replyJobs from '../../src/db/repos/replyJobs.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const llm = {
  calls: 0,
  async complete(_input: CompletionInput): Promise<Completion> {
    llm.calls++;
    return { text: '{"reply":"Ji, bataiye.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

const ADMIN = env.OWNER_ADMIN_NUMBER;
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
/** Pakistani customer numbers, so the owner can type them as 03xx... */
const nextCustomer = () => `9230050000${String(++n).padStart(2, '0')}`;
const local = (waId: string) => `0${waId.slice(2)}`;

const texts = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);
const customerTexts = () => graph.outbound.filter((o) => o.kind === 'text' && o.to !== ADMIN);
const convo = async (waId: string) =>
  (await q<{ id: string; mode: string; mode_reason: string }>('SELECT * FROM conversations WHERE wa_id=$1', [waId]))[0];
const events = (waId: string, kind: string) =>
  q<{ data: Record<string, unknown> }>(
    `SELECT e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id
      WHERE c.wa_id = $1 AND e.kind = $2 ORDER BY e.id`,
    [waId, kind],
  );

const send = (waId: string, body: string) => postSigned(app, P.customerText(ids, { from: waId, name: 'Hina', body }));
const ownerTypes = (waId: string, body: string) => postSigned(app, P.ownerEcho(ids, { to: waId, body }));
async function says(waId: string, body: string): Promise<void> {
  await send(waId, body);
  await settle(adapters);
}
/** Owner sends a command; returns every reply the owner got for it. */
async function admin(body: string, wamid?: string): Promise<(string | undefined)[]> {
  const before = texts(ADMIN).length;
  const res = await postSigned(app, P.customerText(ids, { from: ADMIN, name: 'Owner', body, wamid }));
  expect(res.status).toBe(200);
  await drainBackground();
  return texts(ADMIN).slice(before);
}
async function one(body: string): Promise<string> {
  const replies = await admin(body);
  expect(replies).toHaveLength(1);
  return replies[0] ?? "";
}
const ageModeChange = (waId: string, minutes: number) =>
  q(
    `UPDATE conversations SET mode_changed_at = now() - make_interval(mins => $2),
            last_owner_msg_at = CASE WHEN last_owner_msg_at IS NULL THEN NULL ELSE now() - make_interval(mins => $2) END
      WHERE wa_id = $1`,
    [waId, minutes],
  );

beforeAll(async () => {
  ({ graph } = await setup());
  adapters = { ...createAdapters(), llm };
  app = createApp(adapters);
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(async () => {
  graph.reset();
  llm.calls = 0;
  await q('UPDATE bot_settings SET ai_paused = false, paused_at = NULL');
});
afterEach(async () => {
  await drainBackground();
});

describe('admin channel basics', () => {
  it('help: the approved list, one reply, no conversation, no AI call', async () => {
    expect(await one('help')).toBe(HELP_TEXT);
    expect(await convo(ADMIN)).toBeUndefined();
    expect(llm.calls).toBe(0);
    expect(customerTexts()).toHaveLength(0);
  });

  it('unknown command: the approved reply', async () => {
    expect(await one('kya haal hai')).toBe(UNKNOWN_REPLY);
    expect(await one('orders yesterday')).toBe(UNKNOWN_REPLY);
  });

  it('case insensitive', async () => {
    expect(await one('HELP')).toBe(HELP_TEXT);
    expect(await one('  Orders   Today ')).toMatch(/^Aaj/);
  });

  it('a Meta retry of the same command runs once and replies once', async () => {
    const waId = nextCustomer();
    await says(waId, 'price?');
    const wamid = 'wamid.admin-retry-1';
    expect(await admin(`take ${local(waId)}`, wamid)).toHaveLength(1);
    expect(await admin(`take ${local(waId)}`, wamid)).toHaveLength(0);
    expect(await events(waId, 'mode_change')).toHaveLength(1);
    const [row] = await q<{ command: string; reply: string }>('SELECT * FROM admin_commands WHERE wamid = $1', [wamid]);
    expect(row).toMatchObject({ command: 'take' });
    expect(row?.reply).toContain('ab aap ke paas');
  });

  it('non-text from the admin number (image) is ignored: no reply', async () => {
    const res = await postSigned(app, P.customerMedia(ids, { from: ADMIN, name: 'Owner', kind: 'image', caption: 'help' }));
    expect(res.status).toBe(200);
    await drainBackground();
    expect(texts(ADMIN)).toHaveLength(0);
    const [ev] = await q("SELECT * FROM event_log WHERE kind = 'admin_message' ORDER BY id DESC LIMIT 1");
    expect(ev?.data).toMatchObject({ type: 'image' });
  });

  it('bad or unknown number', async () => {
    expect(await one('ai')).toBe('Number samajh nahi aaya. Misal: ai 03001234567');
    expect(await one('status 03009999999')).toBe('923009999999 ka koi chat nahi mila.');
  });
});

describe('take <number> / ai <number>', () => {
  it('take: chat to owner, pending AI reply cancelled, customer gets nothing', async () => {
    const waId = nextCustomer();
    await send(waId, 'price kya hai?'); // reply waiting in the debounce window
    expect(await one(`take +92 ${waId.slice(2, 5)} ${waId.slice(5)}`)).toBe(
      `Hina (${waId}) ab aap ke paas. AI chup rahega (wapis: ai ${waId}).`,
    );
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_command' });
    expect(await replyJobs.find(Number((await convo(waId))?.id))).toBeNull();
    await settle(adapters);
    expect(texts(waId)).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  it('take pins the chat: no auto-return, even after a long quiet time', async () => {
    const waId = nextCustomer();
    await says(waId, 'salam');
    await one(`take ${local(waId)}`);
    await send(waId, 'hello?');
    await ageModeChange(waId, rules.mode.auto_return_minutes + 600);
    await runAutoReturn();
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_command' });
    expect(texts(waId)).toEqual(['Ji, bataiye.']); // only the reply to "salam"
  });

  it('take on a chat the owner already had (refund rule): reason becomes owner_command', async () => {
    const waId = nextCustomer();
    await says(waId, 'mujhe refund chahiye');
    expect(await convo(waId)).toMatchObject({ mode_reason: 'rule:refund' });
    await one(`take ${waId}`);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_command' });
  });

  it('ai: returns the chat and answers the message the owner left unanswered', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Ji main hoon');
    await send(waId, 'COD hai?');
    expect(await one(`ai ${local(waId)}`)).toBe(`Hina (${waId}) ab AI ke paas. Pending message ka jawab AI dega.`);
    expect(await convo(waId)).toMatchObject({ mode: 'ai', mode_reason: 'owner_command' });
    expect((await events(waId, 'mode_change')).at(-1)?.data).toMatchObject({
      from: 'human',
      to: 'ai',
      reason: 'owner_command',
      previousReason: 'owner_echo',
      replyQueued: true,
    });
    await settle(adapters);
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
  });

  it('ai: nothing unanswered -> switches, sends nothing', async () => {
    const waId = nextCustomer();
    await send(waId, 'price?');
    await ownerTypes(waId, '1450');
    expect(await one(`ai ${waId}`)).toBe(`Hina (${waId}) ab AI ke paas.`);
    await settle(adapters);
    expect(texts(waId)).toEqual([]);
  });

  it('ai on a chat the AI already has', async () => {
    const waId = nextCustomer();
    await says(waId, 'hi');
    expect(await one(`ai ${waId}`)).toBe(`Hina (${waId}) pehle se AI ke paas hai.`);
  });
});

describe('status / waiting / orders today', () => {
  it('status: mode, order, last 3 messages', async () => {
    const waId = nextCustomer();
    await says(waId, 'hair oil price?');
    await says(waId, 'Lahore delivery kitne din?');
    const reply = await one(`status ${local(waId)}`);
    const lines = reply.split('\n');
    expect(lines[0]).toBe(`Hina (${waId}): AI`);
    expect(lines[1]).toBe('Order: koi nahi');
    expect(lines[2]).toMatch(/^24h window: khula \(\d{2} \w{3}, \d{2}:\d{2} tak\)$/); // Phase 7
    expect(lines.slice(3)).toEqual([
      'Last 3:',
      'AI: Ji, bataiye.',
      'Customer: Lahore delivery kitne din?',
      'AI: Ji, bataiye.',
    ]);
  });

  it('status: order in progress shows what is missing; owner mode shows the reason', async () => {
    const waId = nextCustomer();
    await says(waId, 'mujhe complaint karni hai');
    await q(
      `UPDATE conversations SET order_draft = '{"city":"Lahore","quantity":2}', order_draft_updated_at = now() WHERE wa_id = $1`,
      [waId],
    );
    const lines = (await one(`status ${waId}`)).split('\n');
    expect(lines[0]).toBe(`Hina (${waId}): Owner (rule:complaint)`);
    expect(lines[1]).toBe('Order: ban raha hai (missing: name, address)');
  });

  it('waiting: owner chats oldest first with reason; none -> says so', async () => {
    await q("UPDATE conversations SET mode = 'ai', mode_reason = NULL");
    expect(await one('waiting')).toBe('Koi chat aap ke paas nahi. Sab AI ke paas hain.');

    const a = nextCustomer();
    const b = nextCustomer();
    await says(a, 'refund chahiye');
    await says(b, 'hi');
    await one(`take ${b}`);
    await ageModeChange(a, 125);
    const lines = (await one('waiting')).split('\n');
    expect(lines[0]).toBe('Aap ke paas 2 chats (purane pehle):');
    expect(lines[1]).toBe(`1. Hina (${a}) - rule:refund - 2h 5m`);
    expect(lines[2]).toMatch(new RegExp(`^2\\. Hina \\(${b}\\) - owner_command - 0m$`));
  });

  it('orders today: count and total pieces since local midnight', async () => {
    await q('DELETE FROM orders');
    expect(await one('orders today')).toBe('Aaj abhi tak koi order nahi.');
    const waId = nextCustomer();
    await says(waId, 'hi');
    const id = Number((await convo(waId))?.id);
    await q(
      `INSERT INTO orders (conversation_id, quantity, source, created_at) VALUES
         ($1, 2, 'organic', now()), ($1, 1, 'organic', now()), ($1, 5, 'organic', now() - interval '2 days')`,
      [id],
    );
    expect(await one('orders today')).toBe('Aaj 2 orders, total 3 pieces.');
  });
});

describe('pause / resume', () => {
  it('pause holds every reply; resume sends the held ones (one per chat)', async () => {
    expect(await one('pause')).toBe('AI sab chats mein band. Aap sab handle karein (wapis: resume).');
    expect(await one('pause')).toBe('AI pehle se band hai.');
    const a = nextCustomer();
    const b = nextCustomer();
    await says(a, 'price?');
    await says(b, 'COD?');
    expect(customerTexts()).toHaveLength(0);
    expect(llm.calls).toBe(0);
    expect(await convo(a)).toMatchObject({ mode: 'ai' }); // chats are not switched, only held

    expect(await one('resume')).toBe('AI dobara on. Rukay hue jawab ab jayenge.');
    expect(await one('resume')).toBe('AI pehle se on hai.');
    await settle(adapters);
    expect(texts(a)).toEqual(['Ji, bataiye.']);
    expect(texts(b)).toEqual(['Ji, bataiye.']);
  });

  it('owner answers a chat while paused: after resume that chat stays silent', async () => {
    await one('pause');
    const waId = nextCustomer();
    await says(waId, 'price?');
    await ownerTypes(waId, '1450 ka hai');
    await one('resume');
    await settle(adapters);
    expect(texts(waId)).toEqual([]);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_echo' });
  });

  it('pause arriving while a reply is being generated: held, not sent, sent after resume', async () => {
    const waId = nextCustomer();
    await send(waId, 'price?');
    const [job] = await replyJobs.claimDue(new Date(Date.now() + 3_600_000), 300, 10);
    expect(job?.conversationId).toBe(Number((await convo(waId))?.id));
    await one('pause'); // paused after the worker claimed the job
    const { processJob } = await import('../../src/core/replyWorker.js');
    await processJob(adapters, job as replyJobs.ReplyJob);
    expect(texts(waId)).toEqual([]);
    expect((await events(waId, 'reply_held'))[0]?.data).toMatchObject({ reason: 'ai_paused' });
    expect(await replyJobs.find(Number((await convo(waId))?.id))).not.toBeNull();

    await one('resume');
    await settle(adapters);
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
  });

  it('pause survives a restart (stored in the DB)', async () => {
    await one('pause');
    const [row] = await q<{ ai_paused: boolean }>('SELECT ai_paused FROM bot_settings');
    expect(row?.ai_paused).toBe(true);
    expect(await processDueJobs(adapters, new Date(Date.now() + 3_600_000))).toBe(0);
  });

  it('ai <number> while paused says so', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Ji');
    await one('pause');
    expect(await one(`ai ${waId}`)).toBe(`${waId} ab AI ke paas. (AI abhi pause hai: resume likhein.)`);
  });
});
