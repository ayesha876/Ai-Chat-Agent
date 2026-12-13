import { describe, expect, it } from 'vitest';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { decide } from '../../src/core/agent.js';
import type { AgentDecision } from '../../src/core/agentOutput.js';
import { chatNotes, createQuoteSession } from '../../src/core/quoteSession.js';
import { pricingOf } from '../../src/pricing/store.js';

const pricing = pricingOf.printing;
if (!pricing) throw new Error('printing has no pricing.yaml');

const SHIRTS = { product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in', qty: 12 }; // 1250 each, 15000
const MUGS = { product: 'mug_inner', print_type: 'sublimation', qty: 2 }; // 1200 in total
const BOTTLES = { product: 'bottle', print_type: 'uv', qty: 10 }; // printing only: 100 each, 1000
const MANY = { ...SHIRTS, qty: 500 };

const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 0, thinkingTokens: 0, model: 'fake' };
interface Step {
  calls?: object[];
  out: Partial<AgentDecision> & { reply: string };
}

/** A model that uses the calculator as scripted, then answers. */
function scripted(steps: Step[]): LLMProvider & { inputs: CompletionInput[] } {
  const inputs: CompletionInput[] = [];
  return {
    inputs,
    async complete(input): Promise<Completion> {
      const step = steps[inputs.length];
      inputs.push(input);
      step?.calls?.forEach((c) => input.tool?.run(c));
      return { text: JSON.stringify({ action: 'reply', ...step?.out }), usage };
    },
  };
}

async function turn(steps: Step[], saved: unknown[] = [], detailsKnown = true, customerText = 'Ji confirm') {
  const llm = scripted(steps);
  const session = createQuoteSession(pricing as NonNullable<typeof pricing>, '', saved, { detailsKnown, customerText });
  const result = await decide(llm, { systemPrompt: 'S', history: [] }, session.newAttempt);
  return { llm, result, outcome: result.ok ? session.outcome(result.decision) : null };
}

describe('prices in replies', () => {
  it('a price from the calculator is sent, and its details are remembered', async () => {
    const { result, outcome } = await turn([{ calls: [SHIRTS], out: { reply: 'Rs 1250 per piece, total Rs 15000' } }]);
    expect(result).toMatchObject({ ok: true, attempts: 1 });
    expect(outcome?.quotes).toEqual([SHIRTS]);
  });

  it('an invented price is refused once, with the reason, and the second try is used', async () => {
    const { result, llm } = await turn([
      { out: { reply: 'Rs 999 per piece' } },
      { calls: [SHIRTS], out: { reply: 'Rs 1250 per piece' } },
    ]);
    expect(result).toMatchObject({ ok: true, attempts: 2, failures: [{ kind: 'price_guard' }], usage: { inputTokens: 20 } });
    expect(llm.inputs[0]?.correction).toBeUndefined();
    expect(llm.inputs[1]?.correction).toContain('999');
  });

  it('invented twice: nothing is sent', async () => {
    const { result } = await turn([{ out: { reply: 'Rs 999' } }, { out: { reply: 'Rs 998' } }]);
    expect(result).toMatchObject({ ok: false, reason: 'price_guard' });
  });

  it('calls of a refused draft do not count for the next one', async () => {
    const { result } = await turn([
      { calls: [MUGS], out: { reply: 'Rs 999' } },
      { out: { reply: 'Rs 1200 total' } },
    ]);
    expect(result.ok).toBe(false);
  });

  it('an earlier quote may be repeated, until a new one replaces it', async () => {
    expect((await turn([{ out: { reply: 'Ji, total Rs 15000' } }], [SHIRTS])).result.ok).toBe(true);
    const changed = { calls: [{ ...SHIRTS, qty: 10 }], out: { reply: 'Ab total Rs 15000 hai' } };
    expect((await turn([changed, changed], [SHIRTS])).result.ok).toBe(false);
  });

  it('an old total is not used for a new quantity', async () => {
    const stale = { out: { reply: 'Theek hai, total Rs 15000', order: { quantity: 15 } } };
    expect((await turn([stale, stale], [SHIRTS])).result.ok).toBe(false);
  });

  it('a calculator answer without a price forgets the earlier quote: it was for something else', async () => {
    const caps = { product: 'cap_buckle', qty: 12 };
    const { outcome } = await turn([{ calls: [{ ...caps, print_type: 'dtf' }], out: { reply: 'Print ka size kya hoga?' } }], [SHIRTS]);
    expect(outcome?.quotes).toBeNull();
    expect((await turn([{ calls: [MANY], out: { reply: 'Ji' } }], [SHIRTS])).outcome?.quotes).toBeNull();
    expect((await turn([{ out: { reply: 'Aap ka naam?' } }], [SHIRTS])).outcome?.quotes).toBeUndefined();
  });

  it('saved quotes are calculated again, so nonsense in the database allows nothing', async () => {
    expect((await turn([{ out: { reply: 'Rs 5' } }, { out: { reply: 'Rs 5' } }], [{ order_total: 5 }, null])).result.ok).toBe(false);
  });
});

describe('promising to check', () => {
  it.each([
    'Theek hai, 12x12 inch ke hisab se total check kar raha hoon, ek second.',
    'One moment, let me check the price.',
    'ایک منٹ، چیک کر کے بتاتا ہوں۔',
  ])('is refused, because no second message would follow: %s', async (reply) => {
    const { result, llm } = await turn([{ out: { reply } }, { calls: [SHIRTS], out: { reply: 'Total Rs 15000' } }]);
    expect(result).toMatchObject({ ok: true, attempts: 2, decision: { reply: 'Total Rs 15000' } });
    expect(llm.inputs[1]?.correction).toContain('quote_price');
  });

  it.each([
    'Print ka size batayein taake final price check kar sakoon.',
    'Size kya hai? Phir check kar ke batata hoon.',
  ])('asking for a detail is fine: %s', async (reply) => {
    expect((await turn([{ out: { reply } }])).result).toMatchObject({ ok: true, attempts: 1 });
  });

  it('is fine in a handoff', async () => {
    const out = { reply: 'Ek minute, check kar ke batata hoon.', action: 'handoff' as const };
    expect((await turn([{ out }])).result).toMatchObject({ ok: true, attempts: 1 });
  });
});

describe('the owner has to price it', () => {
  it('becomes a handoff even if the model forgets to hand off', async () => {
    const { outcome } = await turn([{ calls: [MANY], out: { reply: 'Ji ho jayega' } }]);
    expect(outcome?.decision).toMatchObject({ action: 'handoff', handoffReason: expect.stringContaining('pieces') });
    expect(outcome?.ownWords).toBe(false);
  });

  it('a printing-only price may be said in its own words, then the owner takes over', async () => {
    const reply = 'Printing Rs 100 per piece hai, bottle ka rate check kar ke batata hoon.';
    const { outcome } = await turn([{ calls: [BOTTLES], out: { reply, action: 'handoff' } }]);
    expect(outcome).toMatchObject({ ownWords: true, decision: { action: 'handoff', reply } });
  });

  it.each([
    'Bottle Rs 100 ki hai.',
    'Printing Rs 100 hai, bottle Rs 400 ki.',
    'Printing Rs 100 hai, theek hai?',
    'Printing Rs 100 hai, owner aap ko batayenge.',
    'Ek minute, check karta hoon.',
  ])('otherwise the fixed holding reply is used: %s', async (reply) => {
    const { outcome } = await turn([{ calls: [BOTTLES], out: { reply, action: 'handoff' } }]);
    expect(outcome?.ownWords).toBe(false);
  });
});

describe('order complete', () => {
  const order = { name: 'Ali', city: 'Lahore', product: 'SG shirt, black', quantity: 12 };
  const done = { reply: 'Order confirm, total Rs 15000', action: 'order_complete' as const, order };

  it('takes printing type, size, quantity and total from the calculator', async () => {
    const { outcome } = await turn([{ out: done }], [SHIRTS]);
    expect(outcome?.ordered).toEqual({ quantity: 12, print_type: 'dtf', print_size: '10x10 in', quoted_total: 15000 });
    expect(outcome?.quotes).toBeNull();
  });

  it.each([
    ['no quote at all', []],
    ['two different quotes: which one was ordered?', [SHIRTS, { ...SHIRTS, print_type: 'sublimation' }]],
    ['a quote for another quantity', [{ ...SHIRTS, qty: 10 }]],
  ])('is refused with %s', async (_why, saved) => {
    const out = { ...done, reply: 'Order confirm, shukriya' };
    expect((await turn([{ out }, { out }], saved)).result).toMatchObject({ ok: false, reason: 'price_guard' });
  });

  it('is refused in the turn that gives the last detail: the customer confirms the full order first', async () => {
    const ask = { reply: '12 shirts, total Rs 15000, Ali, Lahore. Confirm kar dein?', order };
    const { result, llm, outcome } = await turn([{ out: done }, { out: ask }], [SHIRTS], false);
    expect(llm.inputs[1]?.correction).toContain('confirm');
    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(outcome?.ordered).toBeUndefined();
  });

  it.each(['ok confirm, lekin size 24x24 kar dein', 'confirm, sublimation mein', 'ٹھیک ہے ۱۵ کر دیں', 'ok confirm but caps instead', 'haan, polo wali kar dein', 'Hn lekin 15 kar do', 'hn nahi', 'nhi'])(
    'needs a new quote when the confirming message may change the order: %s',
    async (text) => {
      const { llm, result } = await turn([{ out: done }, { calls: [SHIRTS], out: done }], [SHIRTS], true, text);
      expect(llm.inputs[1]?.correction).toContain('quote_price');
      expect(result).toMatchObject({ ok: true, attempts: 2 });
    },
  );

  it.each(['Yes, confirm it', 'Ji confirm', 'haan theek hai, order kar dein', 'جی ٹھیک ہے', '👍', 'Hn', 'hanji', 'yup', 'Oder confirm kardo', 'sab theek hy'])(
    'a plain yes needs no new quote: %s',
    async (text) => {
      expect((await turn([{ out: done }], [SHIRTS], true, text)).result).toMatchObject({ ok: true, attempts: 1 });
    },
  );

  it.each(['reply', 'handoff'] as const)('a claimed price never gets into the saved order details (%s)', async (action) => {
    const out = { reply: 'Aap ka naam?', action, order: { city: 'Lahore', item: 'x', product: 'SG shirt, agreed at Rs 100' } };
    const { outcome } = await turn([{ out }]);
    expect(JSON.stringify(outcome?.decision.order)).not.toContain('100');
    expect(outcome?.decision.order).toMatchObject({ city: 'Lahore' });
  });

  it('the product text on the order may not claim another price', async () => {
    const out = { ...done, order: { ...order, product: 'SG shirt, agreed at Rs 100' } };
    expect((await turn([{ out }, { out }], [SHIRTS])).result).toMatchObject({ ok: false, reason: 'price_guard' });
  });

  it('works when the model asks the calculator again for exactly this order', async () => {
    const two = [SHIRTS, { ...SHIRTS, print_type: 'sublimation' }];
    const { outcome } = await turn([{ out: done }, { calls: [SHIRTS], out: done }], two);
    expect(outcome?.ordered?.quoted_total).toBe(15000);
  });
});

describe('chat notes', () => {
  it('is one short line with the order, the quotes and the summary', () => {
    const notes = chatNotes({ order: { city: 'Lahore' }, saved: [SHIRTS], pricing, summary: 'Wants black shirts.' });
    expect(notes).not.toContain('\n');
    expect(JSON.parse(notes ?? '')).toEqual({
      order: { city: 'Lahore' },
      quotes: [{ ...SHIRTS, per_piece: { plain: 750, printing: 500, total: 1250 }, order_total: 15000 }],
      summary: 'Wants black shirts.',
    });
  });

  it('is left out when nothing is known', () => {
    expect(chatNotes({ order: null, saved: [], pricing, summary: null })).toBeUndefined();
  });
});
