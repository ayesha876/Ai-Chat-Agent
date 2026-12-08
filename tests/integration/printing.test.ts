/**
 * Printing P3 against the real DB ("test" schema): a scripted model that uses the real price
 * calculator, the real pipeline and the fake Graph API. No API calls.
 */
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { formatHandoffAlert } from '../../src/adapters/alerts/whatsapp.js';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { ChatTurn, Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { businesses } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { systemPrompt } from '../../src/core/prompt.js';
import { pool, withTransaction } from '../../src/db/pool.js';
import * as conversations from '../../src/db/repos/conversations.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const SHIRTS = { product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in', qty: 12 };
const HOLD = rules.handoff_rules.holding_replies;

interface Step {
  quote?: object;
  reply: string;
  action?: string;
  order?: object;
}
const llm = {
  inputs: [] as CompletionInput[],
  steps: [] as Step[],
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    const { quote, ...out } = llm.steps.shift() ?? { reply: 'Ji, bataiye.' };
    if (quote) input.tool?.run(quote);
    return { text: JSON.stringify({ action: 'reply', ...out }), usage };
  },
} satisfies LLMProvider & Record<string, unknown>;
const summarizer = {
  seen: [] as { previous: string | null; turns: readonly ChatTurn[] }[],
  fail: false,
  async summarize(previous: string | null, turns: readonly ChatTurn[]) {
    summarizer.seen.push({ previous, turns });
    if (summarizer.fail) throw new Error('down');
    return { text: `Summary ${summarizer.seen.length}`, usage: null };
  },
};

const alerts: string[] = [];
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextNumber = () => `9230080000${String(++n).padStart(2, '0')}`;
const repliesTo = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);

async function says(waId: string, body: string, ...steps: Step[]): Promise<string | undefined> {
  llm.steps = steps;
  expect((await postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body }))).status).toBe(200);
  await settle(adapters);
  return repliesTo(waId).at(-1);
}
const convo = async (waId: string) => {
  const c = await conversations.findByWaId(waId);
  if (!c) throw new Error(`no chat for ${waId}`);
  return c;
};
const savedQuotes = async (waId: string) => (await q<{ quotes: unknown }>('SELECT quotes FROM conversations WHERE wa_id = $1', [waId]))[0]?.quotes;

beforeAll(async () => {
  ({ graph } = await setup('unrouted'));
  const base = createAdapters();
  adapters = {
    ...base,
    llm,
    summarizer,
    alerts: {
      ...base.alerts,
      sendText: async (text: string) => void alerts.push(text),
      sendHandoffAlert: async (a) => void alerts.push(`HANDOFF ${formatHandoffAlert(a)}`),
    },
  };
  app = createApp(adapters);
  (businesses.printing as { aiEnabled: boolean }).aiEnabled = true; // still off in rules.yaml until P4
});
afterAll(async () => {
  (businesses.printing as { aiEnabled: boolean }).aiEnabled = false;
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(() => {
  graph.reset();
  alerts.length = 0;
  llm.inputs = [];
  llm.steps = [];
  summarizer.seen = [];
  summarizer.fail = false;
});

describe('printing chats', () => {
  it('quote, then order: the calculator details are stored with the order', async () => {
    const waId = nextNumber();
    expect(await says(waId, '12 SG shirts DTF 10x10 inch', { quote: SHIRTS, reply: 'Rs 1250 per piece, total Rs 15000.' })).toContain('15000');
    expect(llm.inputs[0]?.systemPrompt).toBe(systemPrompt('printing'));
    expect(llm.inputs[0]?.notes).toBeUndefined();
    expect(await savedQuotes(waId)).toEqual([SHIRTS]);

    const order = { name: 'Ali', city: 'Lahore', product: 'SG shirt, black', quantity: 12, quoted_total: 1 };
    const done = { reply: 'Order confirm, total Rs 15000.', action: 'order_complete', order };
    const ask = { reply: '12 shirts, total Rs 15000, Ali, Lahore. Confirm kar dein?', order };
    expect(await says(waId, 'Ali, Lahore', done, ask)).toBe(ask.reply); // too early: the customer has not confirmed yet
    await says(waId, 'Ji confirm', done);
    expect(JSON.parse(llm.inputs[1]?.notes ?? '{}')).toMatchObject({ quotes: [{ ...SHIRTS, order_total: 15000 }] });
    const rows = await q('SELECT * FROM orders o JOIN conversations c ON c.id = o.conversation_id WHERE c.wa_id = $1', [waId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      business_id: 'printing', quantity: 12, print_type: 'dtf', print_size: '10x10 in', quoted_total: '15000.00',
    });
    expect(await savedQuotes(waId)).toBeNull();
  });

  it('a wrong price twice: nothing is sent and the owner gets the chat', async () => {
    const waId = nextNumber();
    await says(waId, 'shirt printing price?', { reply: 'Rs 999' }, { reply: 'Rs 998' });
    expect(repliesTo(waId)).toEqual([]);
    expect(llm.inputs).toHaveLength(2);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'ai_price_guard' });
    expect(alerts).toHaveLength(1);
  });

  it('above the slab: fixed holding reply and the owner', async () => {
    const waId = nextNumber();
    expect(await says(waId, '500 shirts DTF 10x10 inch chahiye, kitne ki hongi', { quote: { ...SHIRTS, qty: 500 }, reply: 'Ji' })).toBe(HOLD.roman_urdu);
    expect((await convo(waId)).mode).toBe('human');
  });

  it('bottle: the printing-only price is sent, then the owner takes over', async () => {
    const waId = nextNumber();
    const reply = 'Printing Rs 100 per piece hai, bottle ka rate check kar ke batata hoon.';
    const step = { quote: { product: 'bottle', print_type: 'uv', qty: 10 }, reply, action: 'handoff', handoff_reason: 'bottle price' };
    expect(await says(waId, '10 bottles UV print', step)).toBe(reply);
    expect((await convo(waId)).mode).toBe('human');
  });

  it('moving to wood forgets quotes and summary, and the wood AI gets no calculator', async () => {
    const waId = nextNumber();
    await says(waId, '12 SG shirts DTF 10x10 inch', { quote: SHIRTS, reply: 'Total Rs 15000.' });
    const before = await convo(waId);
    expect(await conversations.setSummary(before, 'Printing talk', 1)).toBe(true);
    await withTransaction((tx) => conversations.setBusiness(before.id, 'printing', 'wood', tx));
    expect(await savedQuotes(waId)).toBeNull();
    expect(await convo(waId)).toMatchObject({ summary: null, summaryUntilId: 0 });
    // A late write of the printing turn does not reach the wood chat.
    await conversations.setQuotes(before.id, 'printing', [SHIRTS]);
    expect(await savedQuotes(waId)).toBeNull();
    await says(waId, 'K-12 kitne ka hai?');
    expect(llm.inputs.at(-1)).not.toHaveProperty('tool');
    expect(llm.inputs.at(-1)).not.toHaveProperty('notes');
  });
});

describe('chats that go to the owner', () => {
  it.each([
    ['too_many_pieces', '21 SG shirts DTF 10x10 inch kitne ki hongi?', 'More than 20 pieces: 21'],
    ['design_charges', 'Shirt ke design charges kya hain?', 'design'],
    ['rush_order', 'Mugs urgent chahiye hain mujhe', 'Urgent'],
    ['delivery', 'Mugs ki delivery charges kya hain?', 'delivery'],
    ['bad_print', 'Shirt ka print kharab hai', 'print'],
  ])('%s: no AI call, holding reply, one alert', async (rule, body, alert) => {
    const waId = nextNumber();
    expect(await says(waId, body)).toBe(HOLD.roman_urdu);
    expect(repliesTo(waId)).toHaveLength(1);
    expect(llm.inputs).toHaveLength(0);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: `rule:${rule}` });
    expect(alerts).toEqual([expect.stringContaining(alert)]);
    expect(alerts[0]).toContain(`Code: ${rule}`);
  });

  it.each(['image', 'video', 'document', 'audio'] as const)('%s: the owner gets it with the last quote', async (kind) => {
    const waId = nextNumber();
    await says(waId, '12 SG shirts DTF 10x10 inch kitne ki hongi', { quote: SHIRTS, reply: 'Total Rs 15000.' });
    llm.inputs = [];
    await postSigned(app, P.customerMedia(ids, { from: waId, name: 'Test', kind }));
    await settle(adapters);
    expect(repliesTo(waId).at(-1)).toBe(HOLD.roman_urdu);
    expect(llm.inputs).toHaveLength(0);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:media' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('SG shirt | dtf | 10x10 in | 12 pieces');
    expect(alerts[0]).toContain('Rs 15000');
  });

  it.each([
    ['above 20 pieces, found by the calculator', { ...SHIRTS, qty: 24 }, ['24 pieces', 'Rs 30000', 'too_many_pieces']],
    ['both sides', { product: 'pvc_card', print_type: 'uv', sides: 2, qty: 5 }, ['2 sides', 'double_side']],
    ['bottle', { product: 'bottle', print_type: 'uv', qty: 10 }, ['printing only: Rs 100 per piece', 'price_unconfirmed']],
    ['custom shield', { product: 'acrylic_shield_2x4', width: 3, height: 5, qty: 1 }, ['custom_size']],
  ])('no price from the calculator (%s): the alert says what is known', async (_name, quote, parts) => {
    const waId = nextNumber();
    expect(await says(waId, 'printing wali shirt ya mug ka rate chahiye', { quote, reply: 'Ji' })).toBe(HOLD.roman_urdu);
    expect((await convo(waId)).mode).toBe('human');
    expect(alerts).toHaveLength(1);
    for (const part of parts) expect(alerts[0]).toContain(part);
  });
});

it('after a handoff for too many pieces, "yes" cannot confirm the earlier, smaller quote', async () => {
  const waId = nextNumber();
  await says(waId, '12 SG shirts DTF 10x10 inch kitne ki hongi', { quote: SHIRTS, reply: 'Total Rs 15000.' });
  await says(waId, 'acha 50 shirts kar dein');
  expect(alerts[0]).toContain('More than 20 pieces: 50');
  expect(alerts[0]).toContain('Last quote: SG shirt');
  expect(await savedQuotes(waId)).toBeNull();
});

describe('normal chats do not alert the owner', () => {
  it.each([
    ['20 pieces are fine', ['20 SG shirts DTF 10x10 inch kitne ki?'], { quote: { ...SHIRTS, qty: 20 }, reply: 'Total Rs 25000.' }],
    ['a product question', ['Mugs par kaun si printing hoti hai?', 'Acha, inner mug'], { reply: 'Sublimation hoti hai.' }],
    ['has a design, will answer tomorrow', ['Shirt ka design mere paas hai', 'Kal tak soch ke bataunga'], { reply: 'Theek hai.' }],
  ])('%s', async (_name, turns, step) => {
    const waId = nextNumber();
    for (const body of turns) expect(await says(waId, body, step)).toBe(step.reply);
    expect(llm.inputs).toHaveLength(turns.length);
    expect((await convo(waId)).mode).toBe('ai');
    expect(alerts).toEqual([]);
  });
});

describe('long chats', () => {
  async function chatWith(messages: number): Promise<string> {
    const waId = nextNumber();
    await says(waId, 'shirt printing karwani hai');
    const { id } = await convo(waId);
    await pool.query(
      `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at, business_id)
       SELECT $1::bigint, 'old-' || $1::bigint || '-' || i, CASE WHEN i % 2 = 1 THEN 'in' ELSE 'out' END,
              CASE WHEN i % 2 = 1 THEN 'customer' ELSE 'ai' END, 'text', 'message ' || i, now(), 'printing'
         FROM generate_series(1, $2::int) i`,
      [id, messages - 2],
    );
    return waId;
  }

  it('summarizes all but the last 10 messages, and no message is lost in between', async () => {
    const waId = await chatWith(18);
    await says(waId, 'black colour mein bata dein'); // messages 19 and 20
    expect(summarizer.seen).toHaveLength(1);
    expect(summarizer.seen[0]?.previous).toBeNull();
    expect(summarizer.seen[0]?.turns).toHaveLength(10);

    await says(waId, 'aur white mein');
    const last = llm.inputs.at(-1);
    expect(JSON.parse(last?.notes ?? '{}')).toEqual({ summary: 'Summary 1' });
    expect(last?.history).toHaveLength(11);
    expect(last?.history[0]?.text).toBe('message 9');
    expect(summarizer.seen).toHaveLength(1);
  });

  it('with more messages than fit in one summary, the oldest are summarized first', async () => {
    const waId = await chatWith(60);
    await says(waId, 'black colour mein bata dein');
    const turns = summarizer.seen[0]?.turns.map((t) => t.text).join(' ') ?? '';
    expect(turns).toContain('shirt printing karwani hai');
    expect(turns).toContain('message 28');
    expect(turns).not.toContain('message 29');
  });

  it('old messages imported later do not push the real last messages into the summary', async () => {
    const waId = await chatWith(18);
    const { id } = await convo(waId);
    await pool.query(
      `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at, business_id, origin)
       SELECT $1::bigint, 'imported-' || $1::bigint || '-' || i, 'in', 'customer', 'text', 'imported ' || i, now() - interval '30 days', 'printing', 'history'
         FROM generate_series(1, 12) i`,
      [id],
    );
    await says(waId, 'black colour mein bata dein');
    const turns = summarizer.seen[0]?.turns.map((t) => t.text).join(' ') ?? '';
    expect(turns).toContain('message 8');
    expect(turns).not.toContain('message 9');
    expect(turns).not.toContain('imported');
  });

  it('a failed summary changes nothing: the reply is out and all messages stay', async () => {
    const waId = await chatWith(18);
    summarizer.fail = true;
    expect(await says(waId, 'black colour mein bata dein')).toBe('Ji, bataiye.');
    expect(await convo(waId)).toMatchObject({ mode: 'ai', summary: null });
    await says(waId, 'aur white mein');
    expect(llm.inputs.at(-1)?.history).toHaveLength(21);
  });
});
