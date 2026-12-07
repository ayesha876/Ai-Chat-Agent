import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Pricing, loadPricing } from '../../src/pricing/config.js';
import { type Quote, quotePrice } from '../../src/pricing/engine.js';

const FILE = resolve('businesses/printing/pricing.yaml');
const pricing = loadPricing(FILE);
const quote = (input: unknown, p: Pricing = pricing): Quote => quotePrice(input, p);

/** Loads a copy of pricing.yaml with one piece of text replaced. */
function loadChanged(from: string, to: string): Pricing {
  const text = readFileSync(FILE, 'utf8').replaceAll('\r\n', '\n');
  expect(text).toContain(from);
  const path = join(mkdtempSync(join(tmpdir(), 'pricing-')), 'pricing.yaml');
  writeFileSync(path, text.replace(from, to), 'utf8');
  return loadPricing(path);
}

describe('golden tests from pricing.yaml', () => {
  it('has all 33 of them', () => {
    expect(pricing.golden_tests).toHaveLength(33);
  });

  it.each(pricing.golden_tests.map((g) => [JSON.stringify(g), g] as const))('%s', (_name, g) => {
    const result = quote({
      product: g.product,
      print_type: g.print,
      width: g.w,
      height: g.h,
      unit: g.unit,
      sides: g.sides,
      qty: g.qty ?? 1,
    });
    expect(result.status).toBe(g.expect ?? 'ok');
    if (result.status !== 'ok') return;
    if (g.total !== undefined) expect(result.per_piece.total).toBe(g.total);
    if (g.order_total !== undefined) expect(result.order_total).toBe(g.order_total);
    expect(result.printing_only ? result.per_piece.total : undefined).toBe(g.printing_only);
  });
});

describe('a full quote', () => {
  it('adds product and printing, multiplies by quantity and explains it', () => {
    expect(quote({ product: 'nc_shirt', print_type: 'dtf', width: 4, height: 3, unit: 'in', qty: 12 })).toEqual({
      status: 'ok',
      per_piece: { plain: 850, printing: 60, total: 910 },
      qty: 12,
      order_total: 10920,
      breakdown_text: 'NC shirt Rs 850 + DTF printing 4x3 in Rs 60 = Rs 910 per piece. 12 pieces: Rs 10920.',
    });
  });

  it('says clearly when no printing is included', () => {
    const r = quote({ product: 'sg_shirt', qty: 2 });
    expect(r).toMatchObject({ status: 'ok', per_piece: { plain: 750, printing: 0, total: 750 }, order_total: 1500 });
    expect(r).toHaveProperty('without_printing', true);
    expect(quote({ product: 'mug_mat', print_type: 'sublimation', qty: 1 })).not.toHaveProperty('without_printing');
    expect(r).toHaveProperty('breakdown_text', 'SG shirt Rs 750 per piece, plain, without printing. 2 pieces: Rs 1500.');
  });

  it('covers the UV products that have no golden test', () => {
    const totals = ['china_dairy', 'pvc_card', 'rfid_card', 'nfc_card'].map((product) => {
      const r = quote({ product, print_type: 'uv', width: 2, height: 3, unit: 'in', qty: 1 });
      return r.status === 'ok' ? r.per_piece.total : r.status;
    });
    expect(totals).toEqual([680, 280, 300, 330]);
  });

  it('rounds each piece to a whole rupee before multiplying', () => {
    const r = quote({ product: 'dtf_sticker', print_type: 'dtf', width: 3.5, height: 2.5, unit: 'in', qty: 10 });
    expect(r).toMatchObject({ per_piece: { printing: 44, total: 44 }, order_total: 440 }); // 43.75 each
  });
});

describe('printing types', () => {
  it.each([
    ['mug_china', 'sublimation', 550],
    ['pen', 'metal_laser', 120],
    ['pen', 'uv_laser', 120],
    ['pen', 'laser', 120],
    ['pen', ' UV Laser ', 120],
    ['mug_china', 'Sublimation', 550],
  ])('%s accepts the customer word "%s"', (product, print_type, total) => {
    expect(quote({ product, print_type, qty: 1 })).toMatchObject({ status: 'ok', per_piece: { total } });
  });

  it.each([
    ['cap_chap', 'sublimation'],
    ['mug_mat', 'uv'],
    ['sg_shirt', 'uv'],
    ['pen', 'dtf'],
    ['flex_china', 'dtf'],
  ])('%s with %s is rejected', (product, print_type) => {
    expect(quote({ product, print_type, width: 3, height: 3, unit: 'in', qty: 1 })).toMatchObject({
      status: 'rejected',
      reason_code: 'print_type_not_available',
    });
  });

  it('asks which type when a size is given and the product has two', () => {
    expect(quote({ product: 'sg_shirt', width: 10, height: 10, unit: 'in', qty: 1 })).toMatchObject({
      status: 'needs_input',
      missing: ['print_type'],
    });
  });

  it('uses the only type when a size is given', () => {
    expect(quote({ product: 'cap_chap', width: 3, height: 2, unit: 'in', qty: 1 })).toMatchObject({
      status: 'ok',
      per_piece: { total: 280 },
    });
  });

  it('never quotes a sticker or the UV service as a free plain product', () => {
    for (const product of ['dtf_sticker', 'uv_service']) {
      expect(quote({ product, qty: 5 })).toMatchObject({ status: 'needs_input', missing: ['width', 'height', 'unit'] });
    }
  });
});

describe('missing details', () => {
  it('lists what to ask, in the order to ask it', () => {
    expect(quote({ product: 'sg_shirt', print_type: 'dtf' })).toMatchObject({
      status: 'needs_input',
      missing: ['width', 'height', 'unit', 'qty'],
    });
    expect(quote({ product: 'flex_star', width: 5, height: 3, qty: 1 })).toMatchObject({ missing: ['unit'] });
    expect(quote({ product: 'mug_inner', print_type: 'sublimation' })).toMatchObject({ missing: ['qty'] });
  });
});

describe('unit guard', () => {
  it.each([
    ['sg_shirt', 'dtf', 'ft', 'inches'],
    ['flex_china', undefined, 'in', 'feet'],
  ])('%s in %s %s is rejected', (product, print_type, unit, expected) => {
    const r = quote({ product, print_type, width: 2, height: 2, unit, qty: 1 });
    expect(r).toMatchObject({ status: 'rejected', reason_code: 'wrong_unit' });
    expect(r).toHaveProperty('reason_text', expect.stringContaining(expected));
  });
});

describe('what goes to the owner', () => {
  it.each([
    [{ product: 'sg_shirt', qty: 26 }, 'above_slab'],
    [{ product: 'pvc_card', qty: 101 }, 'above_slab'],
    [{ product: 'pen', print_type: 'laser', qty: 26 }, 'above_slab'], // no slab given: unknown_slab_max_qty
    [{ product: 'acrylic_shield_2x4', qty: 26 }, 'above_slab'],
    [{ product: 'flex_china', width: 2, height: 2, unit: 'ft', qty: 26 }, 'above_slab'],
    [{ product: 'sg_shirt', print_type: 'dtf', width: 4, height: 4, unit: 'in', sides: 2, qty: 1 }, 'double_side'],
    [{ product: 'sg_shirt', print_type: 'dtf', width: 24.5, height: 4, unit: 'in', qty: 1 }, 'size_too_large'],
    [{ product: 'sg_shirt', print_type: 'dtf', width: 4, height: 25, unit: 'in', qty: 1 }, 'size_too_large'],
    [{ product: 'mug_inner', print_type: 'sublimation', width: 30, height: 4, unit: 'in', qty: 1 }, 'size_too_large'],
    [{ product: 'flex_star', width: 10, height: 10.1, unit: 'ft', qty: 1 }, 'size_too_large'],
    [{ product: 'acrylic_shield_2x4', width: 3, height: 5, qty: 1 }, 'custom_size'],
    [{ product: 'acrylic_shield_2x4', width: 2, height: 4, unit: 'in', qty: 1 }, 'size_unit_unconfirmed'],
    [{ product: 'bottle', qty: 1 }, 'price_unconfirmed'],
  ])('%j -> %s', (input, reason_code) => {
    const r = quote(input);
    expect(r).toMatchObject({ status: 'needs_owner', reason_code });
    expect(r).not.toHaveProperty('printing_only');
  });

  it('the limits themselves are still quoted', () => {
    expect(quote({ product: 'sg_shirt', print_type: 'dtf', width: 24, height: 24, unit: 'in', qty: 25 }).status).toBe('ok');
    expect(quote({ product: 'flex_china', width: 10, height: 10, unit: 'ft', qty: 1 }).status).toBe('ok');
    expect(quote({ product: 'acrylic_shield_2x4', print_type: 'uv', width: 4, height: 2, qty: 1 }).status).toBe('ok');
  });

  it('bottle and keychain: the printing-only price comes along, never a total', () => {
    const bottle = quote({ product: 'bottle', print_type: 'uv', qty: 10 });
    expect(bottle).toMatchObject({
      status: 'needs_owner',
      reason_code: 'price_unconfirmed',
      printing_only: { per_piece: 100, order_total: 1000 }, // flat, never per sq inch
    });
    expect(bottle).not.toHaveProperty('order_total');
    expect(quote({ product: 'keychain', print_type: 'uv', width: 2, height: 1, unit: 'in', qty: 3 })).toMatchObject({
      printing_only: { per_piece: 60, order_total: 180 },
    });
  });

  it('quotes a total as soon as the owner has filled in the price', () => {
    const filled = loadChanged('name: "Bottle"\n    plain: to_confirm', 'name: "Bottle"\n    plain: 400');
    expect(quote({ product: 'bottle', print_type: 'laser', qty: 1 }, filled)).toMatchObject({ status: 'ok', order_total: 500 });
  });
});

describe('bad input is refused, never thrown or priced', () => {
  it.each([
    [{ product: 'sg_shirt', qty: 0 }],
    [{ product: 'sg_shirt', qty: -5 }],
    [{ product: 'sg_shirt', qty: 1.5 }],
    [{ product: 'sg_shirt', qty: '5' }],
    [{ product: 'sg_shirt', print_type: 'dtf', width: -4, height: 4, unit: 'in', qty: 1 }],
    [{ product: 'sg_shirt', print_type: 'dtf', width: Number.NaN, height: 4, unit: 'in', qty: 1 }],
    [{ product: 'sg_shirt', print_type: 'dtf', width: 4, height: 4, unit: 'cm', qty: 1 }],
    [{ product: 'dtf_sticker', print_type: 'dtf', width: 0.1, height: 0.1, unit: 'in', qty: 1 }], // would be Rs 0
    [{ product: 'flex_china', width: 0.4, height: 5, unit: 'ft', qty: 1 }],
    [{ product: 'sg_shirt', print_type: 'dtf', width: 201, height: 4, unit: 'in', qty: 1 }],
    [{ product: 'flex_china', width: 101, height: 1, unit: 'ft', qty: 1 }],
    [{ product: 'sg_shirt', qty: 1, discount: 50 }],
    [{ qty: 1 }],
    [null],
    ['sg_shirt'],
  ])('%j', (input) => {
    expect(quote(input)).toMatchObject({ status: 'rejected', reason_code: 'invalid_input' });
  });

  it.each(['shoes', 'constructor', '__proto__'])('unknown product "%s"', (product) => {
    expect(quote({ product, qty: 1 })).toMatchObject({ status: 'rejected', reason_code: 'unknown_product' });
  });
});

describe('pricing.yaml is checked when it is loaded', () => {
  it.each([
    ['a misspelled field', 'slab_max: 25', 'slabmax: 25', /sg_shirt/],
    ['a negative price', 'plain: 750', 'plain: -750', /sg_shirt/],
    ['a price written as text', 'plain: 750', 'plain: "750"', /sg_shirt/],
    ['an unknown printing type', 'print: [dtf, sublimation]', 'print: [dtf, embroidery]', /embroidery/],
    ['sublimation on a product it is not for', 'slab_max: 50\n    print: [dtf]', 'slab_max: 50\n    print: [sublimation]', /cap_chap/],
  ])('%s', (_name, from, to, error) => {
    expect(() => loadChanged(from, to)).toThrow(error);
  });
});
