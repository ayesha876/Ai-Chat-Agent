/**
 * Phase 3 against the real DB ("test" schema) with a scripted LLM (no Gemini calls):
 * debounce timing, one reply per turn, superseded replies, crash recovery,
 * no-reply detection, and order fields merged across turns.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { LEASE_SECONDS, MAX_ATTEMPTS, onJobError, processDueJobs } from '../../src/core/replyWorker.js';
import { pool } from '../../src/db/pool.js';
import * as replyJobs from '../../src/db/repos/replyJobs.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const DEFAULT_REPLY = '{"reply":"Ji, bataiye.","action":"reply"}';

/** Scripted LLM: records inputs; returns queued outputs (or runs a queued hook) then a default reply. */
const llm = {
  inputs: [] as CompletionInput[],
  queue: [] as (string | (() => Promise<string>))[],
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    const next = llm.queue.shift();
    const text = typeof next === 'function' ? await next() : (next ?? DEFAULT_REPLY);
    return { text, usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextCustomer = () => `9230030000${String(++n).padStart(2, '0')}`;

const texts = (waId: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === waId).map((o) => o.body);
const events = (waId: string, kind: string) =>
  q<{ data: Record<string, unknown> }>(
    `SELECT e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id
      WHERE c.wa_id = $1 AND e.kind = $2 ORDER BY e.id`,
    [waId, kind],
  );
const convoId = async (waId: string) =>
  Number((await q<{ id: string }>('SELECT id FROM conversations WHERE wa_id=$1', [waId]))[0]?.id);
const draft = async (waId: string) =>
  (await q<{ order_draft: unknown }>('SELECT order_draft FROM conversations WHERE wa_id=$1', [waId]))[0]?.order_draft;

/** Stores a customer message (schedules/pushes back the reply job) without running the worker. */
const send = (waId: string, body: string) => postSigned(app, P.customerText(ids, { from: waId, name: 'Sana', body }));
async function says(waId: string, body: string): Promise<void> {
  await send(waId, body);
  await settle(adapters);
}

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
beforeEach(() => {
  graph.reset();
  llm.inputs.length = 0;
  llm.queue.length = 0;
});
afterEach(async () => {
  await drainBackground();
});

describe('debounce timing (reply_jobs.schedule / claimDue)', () => {
  const w = { quietSeconds: 4, maxWaitSeconds: 15 };
  const T0 = new Date('2026-11-05T10:00:00.000Z');
  const t = (s: number) => new Date(T0.getTime() + s * 1000);

  it('each message pushes the reply back by quiet_seconds, capped at max_wait after the first', async () => {
    const waId = nextCustomer();
    await send(waId, 'seed'); // creates the conversation (and a job we replace below)
    const id = await convoId(waId);
    await replyJobs.remove(id);

    expect((await replyJobs.schedule(id, 'w1', T0, w)).dueAt).toEqual(t(4));
    expect((await replyJobs.schedule(id, 'w2', t(3), w)).dueAt).toEqual(t(7));
    expect((await replyJobs.schedule(id, 'w3', t(6), w)).dueAt).toEqual(t(10));
    expect((await replyJobs.schedule(id, 'w4', t(9), w)).dueAt).toEqual(t(13));
    const last = await replyJobs.schedule(id, 'w5', t(12), w); // 12+4=16 > 0+15 -> capped
    expect(last.dueAt).toEqual(t(15));
    expect(last).toMatchObject({ generation: 5, lastWamid: 'w5' });

    const claimedEarly = await replyJobs.claimDue(t(14.9), LEASE_SECONDS, 100);
    expect(claimedEarly.find((j) => j.conversationId === id)).toBeUndefined();
    const claimed = await replyJobs.claimDue(t(15), LEASE_SECONDS, 100);
    expect(claimed.find((j) => j.conversationId === id)).toMatchObject({ claimedGeneration: 5 });
    await replyJobs.remove(id);
  });

  it('a message arriving while a reply is being generated starts a new burst', async () => {
    const waId = nextCustomer();
    await send(waId, 'seed');
    const id = await convoId(waId);
    await replyJobs.remove(id);
    await replyJobs.schedule(id, 'w1', T0, w);
    const [claimed] = (await replyJobs.claimDue(t(4), LEASE_SECONDS, 100)).filter((j) => j.conversationId === id);
    const token = claimed?.claimedAt as Date;
    expect(await replyJobs.isCurrent(id, 1, token)).toBe(true); // worker is generating generation 1
    const job = await replyJobs.schedule(id, 'w2', t(30), w);
    expect(job.firstMessageAt).toEqual(t(30));
    expect(job.dueAt).toEqual(t(34));
    // A 2nd message during the same generation stays in that new burst (cap from t(30), not reset again).
    const job3 = await replyJobs.schedule(id, 'w3', t(44), w);
    expect(job3.firstMessageAt).toEqual(t(30));
    expect(job3.dueAt).toEqual(t(45));
    expect(await replyJobs.isCurrent(id, 1, token)).toBe(false);
    await replyJobs.remove(id);
  });

  it('a late message never pulls the reply time forward (keeps a retry backoff)', async () => {
    const waId = nextCustomer();
    await send(waId, 'seed');
    const id = await convoId(waId);
    await replyJobs.remove(id);
    await replyJobs.schedule(id, 'w1', T0, w);
    await replyJobs.retryLater(id, t(60)); // processing failed; retry in a minute
    const job = await replyJobs.schedule(id, 'w2', t(5), w);
    expect(job.dueAt).toEqual(t(60));
    await replyJobs.remove(id);
  });

  it('nothing is sent before the customer goes quiet (real clock, quiet_seconds from rules.yaml)', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    expect(await processDueJobs(adapters, new Date())).toBe(0);
    await drainBackground();
    expect(texts(waId)).toEqual([]);
    const job = await replyJobs.find(await convoId(waId));
    const waitMs = (job?.dueAt.getTime() ?? 0) - Date.now();
    expect(waitMs).toBeGreaterThan(0);
    expect(waitMs).toBeLessThanOrEqual(rules.debounce.quiet_seconds * 1000);
    await settle(adapters);
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
  });
});

describe('one reply per turn', () => {
  it('a burst of 3 messages gets ONE reply, generated once, seeing all 3', async () => {
    const waId = nextCustomer();
    await send(waId, 'Assalam o alaikum');
    await send(waId, 'hair oil ki price?');
    await send(waId, 'aur COD hai?');
    await settle(adapters);

    expect(llm.inputs).toHaveLength(1);
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
    expect(llm.inputs[0]?.history.map((h) => h.text)).toEqual(['Assalam o alaikum', 'hair oil ki price?', 'aur COD hai?']);
    expect((await events(waId, 'reply_sent'))[0]?.data).toMatchObject({ turnMessages: 3 });
    expect(await replyJobs.find(await convoId(waId))).toBeNull();
  });

  it('a message arriving DURING generation: the stale reply is not sent; one reply covers everything', async () => {
    const waId = nextCustomer();
    await send(waId, 'price?');
    // While the first reply is being generated, the customer sends another message.
    llm.queue.push(async () => {
      await send(waId, 'aur Lahore delivery?');
      return '{"reply":"STALE price-only reply","action":"reply"}';
    });
    llm.queue.push('{"reply":"1450 ka hai, Lahore 2-3 din.","action":"reply"}');
    await settle(adapters);

    expect(texts(waId)).toEqual(['1450 ka hai, Lahore 2-3 din.']);
    expect(llm.inputs).toHaveLength(2);
    expect(llm.inputs[1]?.history.map((h) => h.text)).toEqual(['price?', 'aur Lahore delivery?']);
    expect(await events(waId, 'reply_superseded')).toHaveLength(1);
    expect(await replyJobs.find(await convoId(waId))).toBeNull();
  });

  it('a duplicate webhook does not create a second reply', async () => {
    const waId = nextCustomer();
    const payload = P.customerText(ids, { from: waId, name: 'Sana', body: 'hi' });
    await postSigned(app, payload);
    await postSigned(app, payload);
    await settle(adapters);
    expect(texts(waId)).toHaveLength(1);
  });
});

describe('crash safety', () => {
  it('a job claimed by a worker that died is picked up again after the lease', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    const id = await convoId(waId);
    const now = new Date(Date.now() + 60_000);
    expect((await replyJobs.claimDue(now, LEASE_SECONDS, 100)).some((j) => j.conversationId === id)).toBe(true);
    // ...the worker crashes here: nothing sent, job still claimed.
    expect((await replyJobs.claimDue(now, LEASE_SECONDS, 100)).some((j) => j.conversationId === id)).toBe(false);
    const afterLease = new Date(now.getTime() + (LEASE_SECONDS + 1) * 1000);
    expect((await replyJobs.claimDue(afterLease, LEASE_SECONDS, 100)).some((j) => j.conversationId === id)).toBe(true);
    await replyJobs.remove(id);
  });

  it('a worker whose lease expired can neither send nor finish the job (claim token)', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    const id = await convoId(waId);
    const now = new Date(Date.now() + 60_000);
    const slow = (await replyJobs.claimDue(now, LEASE_SECONDS, 100)).find((j) => j.conversationId === id)!;
    const afterLease = new Date(now.getTime() + (LEASE_SECONDS + 1) * 1000);
    const fresh = (await replyJobs.claimDue(afterLease, LEASE_SECONDS, 100)).find((j) => j.conversationId === id)!;

    expect(await replyJobs.isCurrent(id, slow.generation, slow.claimedAt!)).toBe(false); // slow one must not send
    expect(await replyJobs.isCurrent(id, fresh.generation, fresh.claimedAt!)).toBe(true);
    expect(await replyJobs.complete(id, slow.generation, slow.claimedAt!)).toBe(false);
    expect(await replyJobs.find(id)).toMatchObject({ claimedAt: fresh.claimedAt }); // untouched
    expect(await replyJobs.complete(id, fresh.generation, fresh.claimedAt!)).toBe(true);
  });

  it('on startup, claims left by a crashed process are released immediately', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    const id = await convoId(waId);
    await replyJobs.claimDue(new Date(Date.now() + 60_000), LEASE_SECONDS, 100);
    expect((await replyJobs.find(id))?.claimedAt).not.toBeNull();
    expect(await replyJobs.releaseAllClaims()).toBeGreaterThanOrEqual(1);
    expect((await replyJobs.find(id))?.claimedAt).toBeNull();
    await settle(adapters);
    expect(texts(waId)).toHaveLength(1);
  });

  it('a job that keeps failing is retried, then handed to the owner after MAX_ATTEMPTS', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    const id = await convoId(waId);
    const job = (await replyJobs.find(id))!;
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await onJobError(adapters, job, new Error('db blip'));
      expect((await replyJobs.find(id))?.attempts).toBe(i);
    }
    await onJobError(adapters, job, new Error('db blip'));
    expect(await replyJobs.find(id)).toBeNull();
    const [c] = await q<{ mode: string; mode_reason: string }>('SELECT mode, mode_reason FROM conversations WHERE id=$1', [id]);
    expect(c).toMatchObject({ mode: 'human', mode_reason: 'ai_job_failed' });
    expect(await events(waId, 'reply_job_failed')).toHaveLength(MAX_ATTEMPTS);
  });

  it('a customer message is stored and its reply job created in the same transaction', async () => {
    const waId = nextCustomer();
    await send(waId, 'hi');
    expect(await replyJobs.find(await convoId(waId))).toMatchObject({ generation: 1 });
  });
});

describe('no-reply detection', () => {
  it('"ok 👍" after an answer: read receipt only, no LLM call, no message', async () => {
    const waId = nextCustomer();
    await says(waId, 'price?'); // AI answers "Ji, bataiye." (no question)
    graph.reset();
    llm.inputs.length = 0;
    await says(waId, 'ok 👍');
    expect(llm.inputs).toHaveLength(0);
    expect(texts(waId)).toEqual([]);
    expect(graph.outbound.map((o) => o.kind)).toEqual(['read']); // read, no typing
    expect((await events(waId, 'no_reply_needed'))[0]?.data).toMatchObject({ reason: 'closer_only' });
    expect(await replyJobs.find(await convoId(waId))).toBeNull();
  });

  it('"shukriya" + "thanks" burst after an answer: no reply', async () => {
    const waId = nextCustomer();
    await says(waId, 'delivery kitne din?');
    llm.inputs.length = 0;
    await send(waId, 'shukriya');
    await send(waId, 'thanks!');
    await settle(adapters);
    expect(llm.inputs).toHaveLength(0);
  });

  it('"ok" after the AI ASKED a question is an answer and gets a reply', async () => {
    const waId = nextCustomer();
    llm.queue.push('{"reply":"Order confirm kar doon?","action":"reply"}');
    await says(waId, 'order karna hai');
    await says(waId, 'ok');
    expect(llm.inputs).toHaveLength(2);
    expect(texts(waId)).toEqual(['Order confirm kar doon?', 'Ji, bataiye.']);
  });

  it('"ok" as the very first message gets a reply', async () => {
    const waId = nextCustomer();
    await says(waId, 'ok');
    expect(texts(waId)).toHaveLength(1);
  });
});

describe('order extraction across turns', () => {
  const order = (o: object, action = 'reply', reply = 'Ji') => JSON.stringify({ reply, action, order: o });

  it('merges fields from the AI and from the customer text over several turns', async () => {
    const waId = nextCustomer();
    llm.queue.push(order({ name: 'Sana' }));
    await says(waId, 'Order karna hai, naam Sana');
    expect(await draft(waId)).toEqual({ name: 'Sana' });

    llm.queue.push(order({})); // the AI did not repeat the details; we read them from the text
    await says(waId, 'mera number 0301-2345678 hai, Lahore');
    expect(await draft(waId)).toEqual({ name: 'Sana', phone: '923012345678', phone_source: 'customer', city: 'Lahore' });

    llm.queue.push(order({ address: 'House 5, Street 2, Model Town', quantity: '2 bottles', product: 'Herbal Hair Oil' }));
    await says(waId, 'House 5, Street 2, Model Town. 2 bottles hair oil');

    llm.queue.push(order({ name: 'Sana' }, 'order_complete', 'Order confirm ho gaya!'));
    await says(waId, 'haan confirm');

    expect((await events(waId, 'order_complete'))[0]?.data).toEqual({
      order: {
        name: 'Sana',
        phone: '923012345678',
        phone_source: 'customer',
        city: 'Lahore',
        address: 'House 5, Street 2, Model Town',
        quantity: 2,
        product: 'Herbal Hair Oil',
      },
    });
    expect(await draft(waId)).toBeNull(); // cleared for the next order
  });

  it('uses the WhatsApp number when the customer never typed a phone', async () => {
    const waId = nextCustomer();
    llm.queue.push(
      order({ name: 'Ali', city: 'Multan', address: 'Gulgasht', quantity: 1, product: 'Aloe Vera Gel' }, 'order_complete'),
    );
    await says(waId, 'confirm');
    expect((await events(waId, 'order_complete'))[0]?.data).toMatchObject({
      order: { phone: waId, phone_source: 'whatsapp' },
    });
  });

  it('order_complete with missing fields: logged as incomplete, owner alerted, draft kept', async () => {
    const waId = nextCustomer();
    llm.queue.push(order({ name: 'Ali', quantity: 1 }, 'order_complete'));
    await says(waId, 'confirm');
    expect(await events(waId, 'order_complete')).toHaveLength(0);
    expect((await events(waId, 'order_incomplete'))[0]?.data).toMatchObject({ missing: ['city', 'address'] });
    expect(await draft(waId)).toMatchObject({ name: 'Ali', quantity: 1, phone: waId });
  });

  it('a later question about another city does not overwrite the order city', async () => {
    const waId = nextCustomer();
    llm.queue.push(order({ name: 'Ali', city: 'Karachi' }));
    await says(waId, 'order: Ali, Karachi');
    llm.queue.push(order({}));
    await says(waId, 'Lahore mein bhi deliver karte ho?');
    expect(await draft(waId)).toMatchObject({ city: 'Karachi' });
  });

  it('"ji" during an order is not ignored, even when our last message was not a question', async () => {
    const waId = nextCustomer();
    llm.queue.push(order({ name: 'Ali' }, 'reply', 'Theek hai Ali bhai, address bhej dein.'));
    await says(waId, 'order karna hai, naam Ali');
    llm.inputs.length = 0;
    await says(waId, 'ji');
    expect(llm.inputs).toHaveLength(1);
  });

  it('an order draft older than draft_expiry_hours is ignored (customer starts fresh)', async () => {
    const waId = nextCustomer();
    llm.queue.push(order({ name: 'Old Name', address: 'Old address' }));
    await says(waId, 'order');
    await q("UPDATE conversations SET order_draft_updated_at = now() - interval '73 hours' WHERE wa_id = $1", [waId]);
    llm.queue.push(order({ name: 'New Name' }));
    await says(waId, 'naya order');
    expect(await draft(waId)).toEqual({ name: 'New Name' });
  });

  it('a plain question ("Lahore delivery?") does not start an order draft', async () => {
    const waId = nextCustomer();
    await says(waId, 'Lahore delivery kitne din? 0300-1234567');
    expect(await draft(waId)).toBeNull();
  });
});
