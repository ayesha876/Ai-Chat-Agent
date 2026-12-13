/**
 * Phase 2 reply pipeline against the real DB ("test" schema) with a scripted LLM:
 * history, typing/read, JSON validation + retry, silent handoff, AI handoff, order.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { systemPrompt } from '../../src/core/prompt.js';
import { pool } from '../../src/db/pool.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };

/** Fake LLM: records every input; returns queued outputs, then a default valid reply. */
const HOLD = rules.handoff_rules.holding_replies;
const llm = {
  inputs: [] as CompletionInput[],
  queue: [] as string[],
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    return { text: llm.queue.shift() ?? '{"reply":"Ji, bataiye.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

let app: Express;
let adapters: Adapters;
let graph: FakeGraph;
let n = 0;
const nextCustomer = () => `9230020000${String(++n).padStart(2, '0')}`;

const texts = (waId: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === waId).map((o) => o.body);
const mode = async (waId: string) => (await q<{ mode: string }>('SELECT mode FROM conversations WHERE wa_id=$1', [waId]))[0]?.mode;
const events = (waId: string, kind: string) =>
  q<{ data: Record<string, unknown> }>(
    `SELECT e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id
      WHERE c.wa_id = $1 AND e.kind = $2 ORDER BY e.id`,
    [waId, kind],
  );

async function customerSays(waId: string, body: string): Promise<void> {
  await postSigned(app, P.customerText(ids, { from: waId, name: 'Sana', body }));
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

describe('prompt and history', () => {
  it('sends the built system prompt (brand + knowledge) and the chat so far, including owner turns', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'Hair oil ki price?');
    await postSigned(app, P.ownerEcho(ids, { to: waId, body: 'COD available hai' }));
    // Owner echo switched the chat to human; give it back to the AI for this test.
    await q("UPDATE conversations SET mode = 'ai' WHERE wa_id = $1", [waId]);
    await customerSays(waId, 'Lahore delivery kitne din?');

    const last = llm.inputs.at(-1) as CompletionInput;
    expect(last.systemPrompt).toContain('sales assistant for The Crafted Wood.');
    // The full built prompt (whatever catalog businesses/wood/knowledge.md holds) reaches the LLM.
    expect(last.systemPrompt).toBe(systemPrompt('wood'));
    expect(last.history.map((t) => [t.sender, t.text])).toEqual([
      ['customer', 'Hair oil ki price?'],
      ['ai', 'Ji, bataiye.'],
      ['owner', 'COD available hai'],
      ['customer', 'Lahore delivery kitne din?'],
    ]);
  });

  it('the AI sees a misspelled product code the way the catalogue writes it; the stored message stays', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'p o9 tray ki price?');
    expect((llm.inputs.at(-1) as CompletionInput).history.at(-1)?.text).toBe('P-09 tray ki price?');
    const stored = await q<{ body: string }>("SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.wa_id = $1 AND m.sender = 'customer'", [waId]);
    expect(stored[0]?.body).toBe('p o9 tray ki price?');
  });

  it('sends only the last 20 messages, oldest first', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'msg 0');
    const [row] = await q<{ id: string }>('SELECT id FROM conversations WHERE wa_id=$1', [waId]);
    // 24 older messages, one per minute, all before the new customer message.
    for (let i = 1; i <= 24; i++) {
      await q(
        `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at)
         VALUES ($1, $2, 'in', 'customer', 'text', $3, now() - ((30 - $4::int) || ' minutes')::interval)`,
        [row?.id, `wamid.hist.${waId}.${i}`, `msg ${i}`, i],
      );
    }
    await customerSays(waId, 'msg last');
    const history = (llm.inputs.at(-1) as CompletionInput).history;
    expect(history).toHaveLength(20);
    expect(history.at(-1)?.text).toBe('msg last');
    // 27 stored; newest 20 = msg 8..msg 24 (17), then "msg 0", its AI reply, "msg last".
    expect(history.slice(0, 2).map((t) => t.text)).toEqual(['msg 8', 'msg 9']);
  });
});

describe('typing indicator and read receipt', () => {
  it('marks the customer message read with typing BEFORE sending the reply', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'hi');
    const kinds = graph.outbound.map((o) => o.kind);
    expect(kinds.indexOf('read_typing')).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf('read_typing')).toBeLessThan(kinds.indexOf('text'));
    const typing = graph.outbound.find((o) => o.kind === 'read_typing');
    expect(typing?.payload).toMatchObject({ status: 'read', typing_indicator: { type: 'text' } });
  });

  it('a failing read/typing call does not block the reply', async () => {
    const waId = nextCustomer();
    graph.failNext(3, 503, 'read_typing'); // read+typing fails all 3 attempts; the send still works
    await customerSays(waId, 'hi');
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
    expect(await events(waId, 'read_typing_failed')).toHaveLength(1);
  });
});

describe('JSON validation, retry, silent handoff', () => {
  it('invalid JSON once: retries, sends the valid reply, logs the retry', async () => {
    const waId = nextCustomer();
    llm.queue.push('Sure! The price is 1450.', '{"reply":"1450 ka hai.","action":"reply"}');
    await customerSays(waId, 'price?');
    expect(texts(waId)).toEqual(['1450 ka hai.']);
    expect(await mode(waId)).toBe('ai');
    const [retry] = await events(waId, 'llm_retry');
    expect(retry?.data).toMatchObject({ failures: [{ attempt: 1, kind: 'invalid_output' }] });
    const [sent] = await events(waId, 'reply_sent');
    expect(sent?.data).toMatchObject({ attempts: 2, action: 'reply', usage: { model: 'scripted' } });
  });

  it('invalid JSON twice: sends NOTHING, hands off to the owner silently', async () => {
    const waId = nextCustomer();
    llm.queue.push('not json', '{"reply":"hi","action":"maybe"}');
    await customerSays(waId, 'price?');
    expect(llm.inputs).toHaveLength(2);
    expect(texts(waId)).toEqual([]);
    expect(await mode(waId)).toBe('human');
    expect(await events(waId, 'llm_failed')).toHaveLength(1);
    const [change] = await events(waId, 'mode_change');
    expect(change?.data).toMatchObject({ from: 'ai', to: 'human', reason: 'ai_invalid_output' });

    // Owner now has the chat: the AI stays silent on the next message.
    await customerSays(waId, 'hello?');
    expect(llm.inputs).toHaveLength(2);
    expect(texts(waId)).toEqual([]);
  });
});

describe('send failures and handoff safety', () => {
  it('a failed send hands the chat to the owner instead of leaving a dead chat', async () => {
    const waId = nextCustomer();
    graph.failNext(1, 503, 'send'); // a 5xx on send is never retried (Meta may have delivered it)
    await customerSays(waId, 'price?');
    expect(texts(waId)).toEqual([]);
    expect(await mode(waId)).toBe('human');
    expect(await events(waId, 'reply_failed')).toHaveLength(1);
    expect((await events(waId, 'mode_change'))[0]?.data).toMatchObject({ reason: 'ai_send_failed' });
  });

  it('an AI handoff never overwrites an owner takeover that happened meanwhile', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'hi');
    await q("UPDATE conversations SET mode = 'human', mode_reason = 'owner_echo' WHERE wa_id = $1", [waId]);
    const [row] = await q<{ id: string }>('SELECT id FROM conversations WHERE wa_id=$1', [waId]);
    const { handOffIfAi } = await import('../../src/db/repos/conversations.js');
    expect(await handOffIfAi(Number(row?.id), 'ai_handoff')).toBe(false);
    const [c] = await q<{ mode_reason: string }>('SELECT mode_reason FROM conversations WHERE wa_id=$1', [waId]);
    expect(c?.mode_reason).toBe('owner_echo');
  });

  it('skips the LLM entirely when the owner already has the chat', async () => {
    const waId = nextCustomer();
    await customerSays(waId, 'hi');
    const calls = llm.inputs.length;
    await q("UPDATE conversations SET mode = 'human' WHERE wa_id = $1", [waId]);
    const [row] = await q<{ id: string }>('SELECT id FROM conversations WHERE wa_id=$1', [waId]);
    const { replyToCustomer } = await import('../../src/core/reply.js');
    await replyToCustomer({ ...createAdapters(), llm }, Number(row?.id), 'wamid.x');
    expect(llm.inputs.length).toBe(calls);
  });
});

describe('actions', () => {
  it('handoff: sends the rules.yaml holding reply (not the AI wording), then switches to the owner', async () => {
    const waId = nextCustomer();
    const aiWording = 'Owner se poochta hoon, aap ka order number kya hai?';
    llm.queue.push(JSON.stringify({ reply: aiWording, action: 'handoff', handoff_reason: 'parcel not delivered' }));
    await customerSays(waId, 'mera parcel 10 din se nahi aaya');
    expect(texts(waId)).toEqual([HOLD.roman_urdu]);
    expect(await mode(waId)).toBe('human');
    expect((await events(waId, 'ai_handoff'))[0]?.data).toMatchObject({ reason: 'parcel not delivered' });
    expect((await events(waId, 'mode_change'))[0]?.data).toMatchObject({ reason: 'ai_handoff', detail: 'parcel not delivered' });
    expect((await events(waId, 'reply_sent'))[0]?.data).toMatchObject({ action: 'handoff', aiReply: aiWording });
  });

  it('handoff: the holding reply matches the customer script (Urdu)', async () => {
    const waId = nextCustomer();
    llm.queue.push(JSON.stringify({ reply: 'any text', action: 'handoff', handoff_reason: 'not in knowledge' }));
    await customerSays(waId, 'کیا آپ کے پاس سرخ رنگ ہے؟');
    expect(texts(waId)).toEqual([HOLD.urdu]);
  });

  it('handoff with an empty holding reply is silent: nothing sent, chat goes to the owner', async () => {
    const saved = HOLD.roman_urdu;
    HOLD.roman_urdu = '';
    try {
      const waId = nextCustomer();
      llm.queue.push(JSON.stringify({ reply: 'any text', action: 'handoff', handoff_reason: 'not in knowledge' }));
      await customerSays(waId, 'P-50 chahiye mujhe abhi');
      expect(texts(waId)).toEqual([]);
      expect(await mode(waId)).toBe('human');
      expect((await events(waId, 'ai_handoff'))[0]?.data).toMatchObject({ reason: 'not in knowledge' });
    } finally {
      HOLD.roman_urdu = saved;
    }
  });

  it('order_complete: sends the confirmation, logs the order, stays with the AI', async () => {
    const waId = nextCustomer();
    const order = { name: 'Sana', phone: '03001234567', city: 'Lahore', address: 'House 5, Street 2', quantity: 2 };
    llm.queue.push(JSON.stringify({ reply: 'Order confirm ho gaya!', action: 'order_complete', order }));
    await customerSays(waId, 'haan confirm');
    expect(texts(waId)).toEqual(['Order confirm ho gaya!']);
    // Phase 3: the order is normalized (phone in 92XXXXXXXXXX form, source recorded).
    expect((await events(waId, 'order_complete'))[0]?.data).toEqual({
      order: { ...order, phone: '923001234567', phone_source: 'customer' },
    });
    expect(await mode(waId)).toBe('ai');
  });
});
