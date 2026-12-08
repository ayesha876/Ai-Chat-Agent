/** Printing handoff rules (phase P4): what goes to the owner before the AI, and what the alert says. */
import { describe, expect, it } from 'vitest';
import { formatHandoffAlert } from '../../src/adapters/alerts/whatsapp.js';
import { businesses } from '../../src/business/registry.js';
import { type TurnMessage, matchBusinessRule } from '../../src/core/businessHandoff.js';
import { describeOrder } from '../../src/core/handoffDetails.js';
import { createQuoteSession } from '../../src/core/quoteSession.js';
import { pricingOf } from '../../src/pricing/store.js';
import { createQuoteTool } from '../../src/pricing/tool.js';

const pricing = pricingOf.printing;
if (!pricing) throw new Error('printing has no pricing.yaml');
const printing = businesses.printing.handoff;

const text = (body: string): TurnMessage => ({ type: 'text', text: body });
const ruleFor = (body: string) => matchBusinessRule([text(body)], printing)?.rule ?? null;

describe('words that go to the owner', () => {
  it.each([
    ['design_charges', 'Design charges kitne hain?'],
    ['design_charges', 'Aap design bana dein ge?'],
    ['design_charges', 'Can you make a design for me?'],
    ['design_charges', 'ڈیزائن چارجز کتنے ہیں؟'],
    ['rush_order', 'Urgent chahiye 5 mugs'],
    ['rush_order', 'kal tak mil jayega?'],
    ['rush_order', 'I need it by tomorrow'],
    ['rush_order', 'مجھے ارجنٹ چاہیے'],
    ['delivery', 'Delivery charges kya hain?'],
    ['delivery', 'Do you deliver to Multan?'],
    ['delivery', 'Kitne din mein milega?'],
    ['delivery', 'کیا آپ ملتان میں ڈیلیور کرتے ہیں؟'],
    ['bad_print', 'Print kharab hai, dekhein'],
    ['bad_print', 'You sent a wrong print'],
    ['bad_print', 'Reprint kar dein'],
    ['bad_print', 'غلط پرنٹ آیا ہے'],
    ['design_charges', 'Design ka kitna charge hai?'],
    ['design_charges', 'design bhi bana dete hain?'],
    ['rush_order', 'Emergency hai, aaj tak chahiye'],
    ['rush_order', 'جلدی چاہئے'],
    ['delivery', 'Karachi mein delivery hogi?'],
    ['delivery', 'Do you ship to Quetta?'],
    ['delivery', 'kab tak milega'],
    ['delivery', 'ڈلیوری چارجز؟'],
    ['bad_print', 'print saaf nahi hai'],
  ])('%s: %s', (rule, body) => {
    expect(ruleFor(body)).toBe(rule);
  });

  it.each([
    '12 SG shirts DTF 10x10 inch kitne ki?',
    'Design mere paas hai, 5 shirts par print karna hai',
    'Kal tak soch ke bataunga',
    'Urgent nahi hai, aaram se',
    'It is not urgent',
    'Kal tak payment kar dunga',
    'I will send the details by tomorrow',
    'Aaj tak koi masla nahi aya',
    'Please make the design bigger',
    'Print kharab to nahi hoga?',
    'Ali, Lahore, 0300 1234567',
    'Print utar to nahi jayega?',
    'Round neck, black colour',
    'شرٹ پر پرنٹ کروانا ہے',
  ])('stays with the AI: %s', (body) => {
    expect(ruleFor(body)).toBeNull();
  });
});

describe('media', () => {
  it.each(['image', 'video', 'document', 'audio'])('%s goes to the owner', (type) => {
    expect(matchBusinessRule([text('5 shirts'), { type, text: '' }], printing)?.rule).toBe('media');
  });

  it('the holding reply follows the caption, or else the earlier messages', () => {
    const photo = (caption: string) => [{ type: 'image', text: caption }];
    expect(matchBusinessRule(photo('ye mera design hai'), printing)?.language).toBe('roman_urdu');
    expect(matchBusinessRule(photo(''), printing, ['mujhe shirts chahiye'])?.language).toBe('roman_urdu');
    expect(matchBusinessRule(photo(''), printing, ['I need shirts'])?.language).toBe('english');
  });

  it('a sticker does not, and neither does the typed word', () => {
    expect(matchBusinessRule([{ type: 'sticker', text: '[sticker]' }], printing)).toBeNull();
    expect(ruleFor('[image]')).toBeNull();
  });
});

describe('more than 20 pieces', () => {
  it.each([
    '21 shirts ka rate?',
    'Price for 60 SG shirts with DTF print 10x10 inches?',
    '50 round neck shirts chahiye',
    '100 pieces',
    '1,000 visiting cards',
    '۵۰ عدد مگ',
    '5 shirts aur 30 mugs',
    '50 shirt chahiye',
    '50 mug ka rate kya hai',
    'mugs 100',
    'shirts: 50 chahiye',
    'qty 100',
    'Quantity: 25',
    '100 x mugs',
    '2 dozen mugs',
    '1k stickers',
    '50 hoodies',
    '30 items',
    '50 white round neck polo shirts',
    'order by 50 shirts',
    '50 ٹی شرٹس',
    '21 مگز',
  ])('goes to the owner: %s', (body) => {
    expect(matchBusinessRule([text(body)], printing)).toMatchObject({ rule: 'too_many_pieces' });
  });

  it.each([
    '20 shirts ka rate?',
    '10 shirts, 24 inch print',
    '12x24 shirts par',
    'Rs 500 shirts?',
    '1000 per piece kar dein',
    '700 shirt ki price zyada hai',
    'shirts 24x24 inch',
    'shirt 500 mein de dein',
    'Shirts 12 by 24 inch',
    '1 dozen mugs',
    'qty 20',
    '03001234567',
  ])('stays with the AI: %s', (body) => {
    expect(ruleFor(body)).toBeNull();
  });

  it('tells the owner how many', () => {
    expect(matchBusinessRule([text('60 SG shirts')], printing)).toMatchObject({ reason: expect.stringContaining('60') });
  });

  it('wood has no such rules', () => {
    expect(matchBusinessRule([text('100 pieces urgent'), { type: 'image', text: '' }], businesses.wood.handoff)).toBeNull();
  });
});

const SHIRTS = { product: 'sg_shirt', print_type: 'dtf', width: 10, height: 10, unit: 'in', qty: 20 };
const BOTTLES = { product: 'bottle', print_type: 'uv', qty: 10 };

describe('the limit inside the calculator', () => {
  it('gives the AI no price above 20 pieces, whatever the product', () => {
    const tool = createQuoteTool(pricing, 20);
    expect(JSON.parse(tool.run(SHIRTS)).status).toBe('ok');
    for (const input of [{ ...SHIRTS, qty: 21 }, { ...BOTTLES, qty: 21 }, { product: 'pvc_card', print_type: 'uv', qty: 21 }]) {
      expect(JSON.parse(tool.run(input))).toEqual({
        status: 'needs_owner',
        reason_code: 'too_many_pieces',
        reason_text: 'More than 20 pieces.',
      });
    }
  });

  const session = (saved: unknown[] = []) =>
    createQuoteSession(pricing, '', saved, { detailsKnown: true, customerText: 'ji confirm', maxPieces: 20 });

  it('an order above 20 pieces is never completed, even without the calculator', () => {
    const s = session([SHIRTS]);
    const { check } = s.newAttempt();
    const decision = { reply: 'Order confirm', action: 'order_complete' as const, order: { product: 'SG shirt', quantity: 25 } };
    expect(check(decision)).toEqual([]);
    expect(s.outcome(decision)).toMatchObject({ decision: { action: 'handoff' }, ownWords: false, quotes: null });
  });

  it('a saved quote above the limit is not used', () => {
    const s = session([{ ...SHIRTS, qty: 25 }]);
    expect(s.newAttempt().check({ reply: 'Total Rs 31250', action: 'reply' }).length).toBeGreaterThan(0);
  });
});

describe('what the owner sees', () => {
  const callFor = (input: object, max = 20) => {
    const tool = createQuoteTool(pricing, max);
    tool.run(input);
    return tool.calls().at(-1);
  };

  it('product, printing type, size, quantity, price and reason code', () => {
    const details = describeOrder({ pricing, call: callFor({ ...SHIRTS, qty: 25 }), saved: undefined, order: null });
    expect(details).toContain('SG shirt | dtf | 10x10 in | 25 pieces');
    expect(details).toContain('Rs 31250');
    expect(details).toContain('too_many_pieces');
  });

  it('the printing-only price of a bottle', () => {
    const details = describeOrder({ pricing, call: callFor(BOTTLES), saved: undefined, order: null });
    expect(details).toContain('printing only: Rs 100 per piece, Rs 1000 total');
    expect(details).toContain('price_unconfirmed');
  });

  it('both sides', () => {
    const details = describeOrder({ pricing, call: callFor({ product: 'pvc_card', print_type: 'uv', sides: 2, qty: 5 }), saved: undefined, order: null });
    expect(details).toContain('2 sides');
    expect(details).toContain('double_side');
  });

  it('without a new quote: the last one', () => {
    const details = describeOrder({ pricing, saved: SHIRTS, order: { product: 'SG shirt, black', quantity: 20 } });
    expect(details).toContain('Order so far: SG shirt | dtf | 10x10 in | 20 pieces');
    expect(details).toContain('Last quote: SG shirt');
  });

  it('never mixes an old quote with a new order', () => {
    const details = describeOrder({ pricing, saved: { product: 'mug_china', print_type: 'sublimation', qty: 10 }, order: { product: 'shirts', quantity: 50 } });
    expect(details?.split('\n')[0]).toBe('Order so far: shirts | 50 pieces');
    expect(details).toContain('Last quote: China mug');
  });

  it('the reason code of a fixed rule', () => {
    expect(describeOrder({ pricing, order: null, code: 'delivery' })).toBe('Code: delivery');
  });

  it('without any quote: what is known of the order, or nothing', () => {
    expect(describeOrder({ pricing, order: { product: 'Printed mugs', quantity: 6 } })).toContain('Printed mugs | 6 pieces');
    expect(describeOrder({ pricing, order: null })).toBeUndefined();
  });

  it('comes before the customer text, so a long message cannot cut it off', () => {
    const alert = { phone: '923001112223', source: 'organic', reason: 'r', summary: 'customer text' };
    const out = formatHandoffAlert({ ...alert, details: 'Order: mugs' });
    expect(out.indexOf('Order: mugs')).toBeGreaterThan(0);
    expect(out.indexOf('Order: mugs')).toBeLessThan(out.indexOf('customer text'));
    expect(formatHandoffAlert(alert).split('\n')).toHaveLength(4);
  });
});
