/**
 * The owner rules that both businesses share, against the real DB ("test" schema): 20 pieces or more,
 * media, and orders above Rs 15,000. A scripted model, the real calculator and the fake Graph API.
 */
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { formatHandoffAlert } from '../../src/adapters/alerts/whatsapp.js';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { businesses } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { pool } from '../../src/db/pool.js';
import * as conversations from '../../src/db/repos/conversations.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const HOLD = rules.handoff_rules.holding_replies.roman_urdu;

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

const alerts: string[] = [];
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextNumber = () => `9230090000${String(++n).padStart(2, '0')}`;
const repliesTo = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);

async function says(waId: string, body: string, ...steps: Step[]): Promise<string | undefined> {
  llm.steps = steps;
  await postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body }));
  await settle(adapters);
  return repliesTo(waId).at(-1);
}
const convo = (waId: string) => conversations.findByWaId(waId);
const draft = async (waId: string) =>
  (await q<{ order_draft: unknown }>('SELECT order_draft FROM conversations WHERE wa_id = $1', [waId]))[0]?.order_draft;
const orders = (waId: string) =>
  q('SELECT o.* FROM orders o JOIN conversations c ON c.id = o.conversation_id WHERE c.wa_id = $1', [waId]);

beforeAll(async () => {
  ({ graph } = await setup('unrouted'));
  const base = createAdapters();
  adapters = {
    ...base,
    llm,
    alerts: {
      ...base.alerts,
      sendText: async (text: string) => void alerts.push(text),
      sendHandoffAlert: async (a) => void alerts.push(formatHandoffAlert(a)),
    },
  };
  app = createApp(adapters);
  (businesses.printing as { aiEnabled: boolean }).aiEnabled = true; // still off in rules.yaml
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
});

const SHIRTS = { product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in' };
const CASES = {
  wood: {
    hello: 'P-01 tray ki price?',
    nineteen: ['P-01 8x12 ke 19 pieces chahiye', { reply: 'P-01 8x12 Rs 512 ki hai.' }],
    twenty: 'P-01 8x12 ke 20 pieces chahiye',
    item: 'P-01',
    size: '8x12',
    threeItems: 'P-01 7 pieces, P-02 7 pieces, K-12 7 pieces chahiye',
    total: 'Total Rs 10240.',
  },
  printing: {
    hello: 'SG shirts par DTF print hota hai?',
    nineteen: ['19 SG shirts DTF 10x10 inch', { quote: { ...SHIRTS, qty: 19 }, reply: 'Total Rs 23750.' }],
    twenty: '20 SG shirts DTF print chahiye',
    item: 'SG shirt, DTF',
    size: '10x10 inch',
    threeItems: '7 shirts, 7 mugs aur 7 caps chahiye',
    total: 'Total Rs 25000.',
  },
} as const;

describe.each(['wood', 'printing'] as const)('%s', (id) => {
  const c = CASES[id];

  it('19 pieces: the bot handles it', async () => {
    const waId = nextNumber();
    const [body, step] = c.nineteen;
    expect(await says(waId, body, step)).toBe(step.reply);
    expect(await convo(waId)).toMatchObject({ businessId: id, mode: 'ai' });
    expect(alerts).toEqual([]);
  });

  it('20 pieces: the bot collects the details without a price, saves them, then the owner', async () => {
    const waId = nextNumber();
    const order = { product: c.item, quantity: 20 };
    expect(await says(waId, c.twenty, { reply: 'Size kya chahiye?', order })).toBe('Size kya chahiye?');
    expect(llm.inputs.every((i) => !i.tool)).toBe(true); // no calculator, so no price
    expect((await convo(waId))?.mode).toBe('ai');

    const full = { ...order, size: c.size, name: 'Ali', city: 'Lahore' };
    expect(await says(waId, `${c.size}, Ali, Lahore`, { reply: c.total, order: full })).toBe(HOLD);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:too_many_pieces' });
    expect(await draft(waId)).toMatchObject(full);
    expect(await orders(waId)).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    for (const part of [c.item, c.size, '20 pieces', 'Ali', 'Lahore']) expect(alerts[0]).toContain(part);
    expect(repliesTo(waId).join(' ')).not.toMatch(/Rs/);
  });

  it('the customer only answers "20": no price goes out', async () => {
    const waId = nextNumber();
    await says(waId, c.hello, { reply: 'Ji, kitne pieces chahiye?' });
    const order = { product: c.item, quantity: 20 };
    const quote = { ...SHIRTS, qty: 20 };
    expect(await says(waId, '20', { quote, reply: c.total, order }, { reply: 'Aap ka naam?', order })).toBe('Aap ka naam?');
    expect(await draft(waId)).toMatchObject(order);
  });

  it('a price, or nothing new from the customer: the owner at once', async () => {
    const waId = nextNumber();
    const order = { product: c.item, quantity: 20 };
    await says(waId, c.twenty, { reply: 'Size kya chahiye?', order });
    expect(await says(waId, 'pehle total batao', { reply: 'Size kya chahiye?', order })).toBe(HOLD);
    expect((await convo(waId))?.mode).toBe('human');
    const other = nextNumber();
    expect(await says(other, c.twenty, { reply: `${c.total} Size?`, order })).toBe(HOLD);
    expect((await convo(other))?.mode).toBe('human');
  });

  it('3 items of 7 pieces each: 21 pieces, the owner', async () => {
    const waId = nextNumber();
    const items = [{ name: 'A', quantity: 7 }, { name: 'B', quantity: 7 }, { name: 'C', quantity: 7 }];
    const order = { items, quantity: 7, size: c.size, name: 'Ali', city: 'Lahore' };
    expect(await says(waId, c.threeItems, { reply: c.total, order })).toBe(HOLD);
    expect(await convo(waId)).toMatchObject({ businessId: id, mode: 'human', modeReason: 'rule:too_many_pieces' });
    expect(await draft(waId)).toMatchObject({ product: 'A x7, B x7, C x7', quantity: 21, name: 'Ali' });
    expect(alerts[0]).toContain('21 pieces');
  });

  it.each(['audio', 'image', 'video', 'document'] as const)('%s: the owner', async (kind) => {
    const waId = nextNumber();
    await says(waId, c.hello, { reply: 'Ji.' });
    llm.inputs = [];
    await postSigned(app, P.customerMedia(ids, { from: waId, name: 'Test', kind }));
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ businessId: id, mode: 'human', modeReason: 'rule:media' });
    expect(llm.inputs).toHaveLength(0);
    expect(alerts).toHaveLength(1);
  });
});

describe('order above Rs 15,000: saved, then the owner', () => {
  const customer = { name: 'Ali', city: 'Lahore', address: 'House 5, Johar Town' };
  async function placesOrder(hello: string, quote: object | undefined, order: object, confirm: string) {
    const waId = nextNumber();
    await says(waId, hello, { quote, reply: 'Ji, naam aur city?', order });
    await says(waId, 'Ali, Lahore, House 5, Johar Town', { reply: 'Confirm kar dein?', order: { ...order, ...customer } });
    expect(await says(waId, 'Ji confirm', { reply: confirm, action: 'order_complete', order: { ...order, ...customer } })).toBe(confirm);
    return waId;
  }
  const isWithOwner = async (waId: string, total: string) => {
    expect(await orders(waId)).toEqual([expect.objectContaining({ name: 'Ali', quoted_total: total })]);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:high_value_order' });
    expect(alerts).toHaveLength(1);
  };

  it('printing, Rs 15,500', async () => {
    const quote = { ...SHIRTS, height: 16, qty: 10 };
    const waId = await placesOrder('10 SG shirts DTF 10x16 inch', quote, { product: 'SG shirt', quantity: 10 }, 'Order note ho gaya, total Rs 15500.');
    await isWithOwner(waId, '15500.00');
  });

  it('printing, exactly Rs 15,000: stays with the bot', async () => {
    const quote = { ...SHIRTS, qty: 12 };
    const waId = await placesOrder('12 SG shirts DTF 10x10 inch', quote, { product: 'SG shirt', quantity: 12 }, 'Order note ho gaya, total Rs 15000.');
    expect(await orders(waId)).toHaveLength(1);
    expect((await convo(waId))?.mode).toBe('ai');
  });

  it('wood, Rs 15,500', async () => {
    // 5 x Rs 700 and 5 x Rs 2400 in the catalogue.
    const items = [{ name: 'P-01 12x16', quantity: 5 }, { name: 'P-09 22x22', quantity: 5 }];
    const waId = await placesOrder('P-01 12x16 ke 5 pieces aur P-09 22x22 ke 5 pieces chahiye', undefined, { items }, 'Order note ho gaya hai.');
    await isWithOwner(waId, '15500.00');
  });
});

it('a voice note before the business is known: the owner', async () => {
  const waId = nextNumber();
  await postSigned(app, P.customerMedia(ids, { from: waId, name: 'Test', kind: 'audio' }));
  await settle(adapters);
  expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:media' });
  expect(alerts).toHaveLength(1);
});
