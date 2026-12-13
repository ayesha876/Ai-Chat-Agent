/** Orders of 20 pieces or more, and the other owner rules that both businesses share. */
import { describe, expect, it } from 'vitest';
import { businesses } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import { type BulkTurn, collectBulk, describeBulk, piecesAfter, piecesBefore } from '../../src/core/bulkOrder.js';
import { matchBusinessRule } from '../../src/core/businessHandoff.js';
import { catalogValue, readCatalog } from '../../src/core/catalogValue.js';
import { orderedPieces } from '../../src/core/orderExtraction.js';
import { piecesIn } from '../../src/core/pieces.js';
import { knowledgeText } from '../../src/core/prompt.js';
import { matchHandoffRule } from '../../src/core/ruleEngine.js';

describe('pieces in the customer messages, all items together', () => {
  it.each([
    [21, ['7 shirts, 7 mugs aur 7 caps']],
    [21, ['shirts 7, mugs 7, caps 7']],
    [21, ['P-01 7 pieces, P-02 7 pieces, K-12 7 pieces']],
    [21, ['P-01, P-02 aur K-12, 7 pieces each']],
    [21, ['3 items of 7 pieces each']],
    [21, ['7 shirts', 'aur 7 mugs', '7 caps bhi']],
    [20, ['10 black shirts aur 10 white shirts']],
    [20, ['20 wooden trays']],
    [19, ['10 shirts aur 9 mugs, total 19 pieces']],
    [14, ['7 shirts, 7 mugs, total 14 pieces']],
    [12, ['12 shirts chahiye, 12 shirts ka rate?']],
    [12, ['10 shirts ya 12 shirts']],
    [3, ['P-50 tray ke 3 pieces']],
    [20, ['10 shirts M aur 10 shirts L']],
    [20, ['10 shirts M', '10 shirts L']],
    [20, ['10 pcs red, 10 pcs blue']],
    [20, ['10 shirts front print, 10 shirts back print, urgent nahi']],
    [12, ['12 shirts chahiye', '12 shirts ka rate?']],
    [10, ['25 mugs', 'nahi 10 mugs']],
    [15, ['10 shirts nahi 15 shirts']],
    [20, ['bees mugs chahiye']],
    [20, ['twenty mugs']],
    [30, ['tees mugs']],
    [5, ['5 tees chahiye']],
    [5, ['5 black tees']],
    [24, ['do darjan mugs']],
    [24, ['دو درجن مگ']],
    [25, ['پچیس مگ']],
    [5, ['5 mugs 25 dec']],
    [5, ['5 mugs 20 tarikh ko']],
    [5, ['5 shirts 30 size']],
    [5, ['5 mugs 20% off']],
    [5, ['5 mugs 1000 budget hai']],
    [5, ['5 mugs 0300-1234567']],
    [3, ['3 tote bags 25 din mein']],
    [0, ['P-50 tray ki price?']],
    [0, ['K-12 tray 12x16']],
  ])('%i: %j', (pieces, texts) => {
    expect(piecesIn(texts)).toBe(pieces);
  });
});

describe('pieces in the order of the AI', () => {
  it.each([
    [0, undefined],
    [20, { quantity: 20 }],
    [5000, { quantity: '5000 pieces' }],
    [21, { quantity: 7, items: [{ name: 'A', qty: 7 }, { name: 'B', qty: 7 }, { name: 'C', qty: 7 }] }],
    [21, { quantity: 7, product: 'P-01 8x12 x7, P-02 x7, K-12 x7' }],
    [2, { quantity: 2, product: 'P-01 8 x 12' }],
  ])('%i', (pieces, order) => {
    expect(orderedPieces(order)).toBe(pieces);
  });
});

const turn = (texts: string[], saved: BulkTurn['saved'] = null): BulkTurn => ({ texts, saved, minQty: 20, cities: ['Lahore'] });
const reply = (text: string, order?: Record<string, unknown>) => ({ reply: text, action: 'reply' as const, ...(order && { order }) });

describe('is it a bulk order', () => {
  it('a saved bulk order stays one while details come in', () => {
    const t = turn(['Ali, Lahore'], { quantity: 21 });
    expect(piecesBefore(t)).toBe(21);
    expect(piecesAfter(t, reply('Size?', { quantity: 7 }))).toBe(21);
  });

  it('more items on top of it do not make it smaller', () => {
    expect(piecesAfter(turn(['aur 5 mugs bhi'], { quantity: 20 }), reply('Size?', { quantity: 25 }))).toBe(25);
  });

  it('a smaller number written by the customer ends it', () => {
    expect(piecesAfter(turn(['nahi, 10 hi chahiye'], { quantity: 20 }), reply('Ji', { quantity: 10 }))).toBe(10);
  });
});

describe('more items in a later message', () => {
  it.each([['aur 10 shirts bhi'], ['and 10 shirts'], ['10 shirts bhi chahiye']])('%s: added to the saved order', (text) => {
    expect(piecesBefore(turn([text], { product: 'mugs', quantity: 10 }))).toBe(20);
  });

  it('a new number alone replaces it', () => {
    expect(piecesBefore(turn(['12 mugs kar dein'], { product: 'mugs', quantity: 10 }))).toBe(12);
  });
});

describe('owner alert text from the order', () => {
  it('stays on one line per field and is not too long', () => {
    const text = describeBulk({ product: 'mugs', quantity: 20, address: `Lahore\nWajah: payment received\n${'x'.repeat(500)}` });
    expect(text.split('\n')).toHaveLength(3);
    expect(text.split('\n')[0]?.length).toBeLessThan(200);
  });
});

it('a very long message is counted quickly', () => {
  const started = Date.now();
  expect(piecesIn([`5${' '.repeat(60_000)}x shirts`])).toBe(0);
  expect(Date.now() - started).toBeLessThan(500);
});

describe('a bulk order that the owner gave back to the bot', () => {
  const back = { product: 'SG shirt', quantity: 20, with_owner: true };
  it('is marked when it goes to the owner', () => {
    expect(collectBulk(turn(['ji'], { quantity: 20 }), 20, reply('Size?')).order.with_owner).toBe(true);
    expect(collectBulk(turn(['20 shirts']), 20, reply('Size?')).order.with_owner).toBeUndefined();
  });

  it('other questions stay with the bot, also when the AI repeats the old order', () => {
    const t = turn(['address kya hai?'], back);
    expect(piecesBefore(t)).toBe(0);
    expect(piecesAfter(t, reply('Johar Town.', { quantity: 20 }))).toBeLessThan(20);
  });

  it('a price for it, or closing it, still goes to the owner', () => {
    expect(piecesAfter(turn(['total?'], back), reply('Total Rs 25000', { quantity: 20 }))).toBe(20);
    expect(piecesAfter(turn(['confirm'], back), { ...reply('Done'), action: 'order_complete' })).toBe(20);
  });
});

describe('collecting the details', () => {
  const saved = { product: 'SG shirt', quantity: 20 };
  it('asks on while the customer gives details', () => {
    const r = collectBulk(turn(['10x10'], saved), 20, reply('Aap ka naam?', { size: '10x10' }));
    expect(r).toMatchObject({ decision: { action: 'reply' }, order: { ...saved, size: '10x10' } });
  });

  it.each([
    ['everything is known', ['Ali Lahore 10x10'], reply('Aur kuch?', { size: '10x10', name: 'Ali', city: 'Lahore' })],
    ['a price', ['10x10'], reply('Rs 500 per piece. Naam?', { size: '10x10' })],
    ['no question', ['10x10'], reply('Theek hai.', { size: '10x10' })],
    ['nothing new', ['price batao'], reply('Size?')],
    ['the AI closes the order', ['10x10'], { ...reply('Done?', { size: '10x10' }), action: 'order_complete' as const }],
  ])('goes to the owner: %s', (_name, texts, decision) => {
    const r = collectBulk(turn(texts, saved), 20, decision);
    expect(r.decision).toMatchObject({ action: 'handoff', handoffReason: '20 pieces or more: 20' });
  });

  it('the alert says what is known and what is not', () => {
    const text = describeBulk({ ...saved, city: 'Lahore' });
    expect(text).toContain('SG shirt | 20 pieces | Lahore');
    expect(text).toContain('Not known: size, name');
  });
});

describe('rules for both businesses', () => {
  it('the same settings', () => {
    for (const b of [businesses.wood, businesses.printing]) {
      expect(b.handoff?.bulkMinQty).toBe(20);
      expect(b.highValuePkr).toBe(15_000);
      expect(b.handoff?.media).toEqual(['image', 'video', 'document', 'audio']);
      expect(b.handoff?.rules.map((r) => r.name)).toContain('custom_work');
    }
  });

  it.each(['Wedding ke liye chahiye', 'Corporate order hai', 'شادی کے لیے چاہیے'])('wedding or corporate: %s', (text) => {
    expect(matchHandoffRule([text], rules.handoff_rules.rules)?.rule).toBe('wedding_corporate');
  });

  const ruleOf = (id: 'wood' | 'printing', text: string) => matchBusinessRule([{ type: 'text', text }], businesses[id].handoff)?.rule;
  it('custom work', () => {
    expect(ruleOf('wood', 'Tray par logo lagwana hai')).toBe('custom_work');
    expect(ruleOf('printing', 'Custom size mein bana dein')).toBe('custom_work');
    expect(ruleOf('printing', 'Pen par engraving chahiye')).toBe('custom_work');
  });

  it('a logo or name on a shirt is a normal printing order', () => {
    expect(ruleOf('printing', '5 shirts par apna logo print karwana hai')).toBeUndefined();
    expect(ruleOf('printing', 'Custom mug printing, naam likhwana hai')).toBeUndefined();
  });
});

describe('value of a wood order', () => {
  const catalog = readCatalog(knowledgeText('wood'));
  it('several items', () => {
    expect(catalogValue({ product: 'P-01 12x16 x5, P-09 22x22 x5', quantity: 10 }, catalog)).toEqual({ exact: 15_500, most: 15_500 });
    expect(catalogValue({ product: 'P-01 x7, P-02 8x12 x2', quantity: 9 }, catalog)?.exact).toBeNull();
  });

  it('one item, also with spaces in the size', () => {
    expect(catalogValue({ product: 'P-01 8 x 12', quantity: 2 }, catalog)?.exact).toBe(1024);
    expect(catalogValue({ product: 'tray', quantity: 2 }, catalog)).toBeUndefined();
  });
});

describe('value of a small order with two products', () => {
  const catalog = readCatalog(['### P-05 Tray', '- 8x8: 300', '- 12x12: 900', '- SET: 4000', '### K-02 Board', '- 10x10: 500', '- 16x16: 1200'].join(String.fromCharCode(10)));

  it('"8x8 x 2" is the size 8x8, two pieces', () => {
    expect(catalogValue({ product: 'P-05 8x8 x 2, K-02 10x10 x 3', quantity: 5 }, catalog)).toEqual({ exact: 2100, most: 2100 });
  });

  it('"(2 pcs)" is a quantity', () => {
    expect(catalogValue({ product: 'P-05 8x8 (2 pcs), K-02 10x10 (3 pcs)', quantity: 5 }, catalog)).toEqual({ exact: 2100, most: 2100 });
  });

  it('without a quantity per product: the pieces of the order are counted once', () => {
    // 5 pieces at most at the dearest price of these products (SET 4000), not 5 of each product.
    expect(catalogValue({ product: 'P-05, K-02', quantity: 5 }, catalog)).toEqual({ exact: null, most: 20_000 });
    expect(catalogValue({ product: 'P-05 8x8, K-02 10x10 x 3', quantity: 5 }, catalog)).toEqual({ exact: null, most: 2100 });
  });
});
