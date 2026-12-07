import { describe, expect, it } from 'vitest';
import { requiredFields } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import {
  fromCustomerText,
  fromModelOrder,
  isEmptyDraft,
  mergeDrafts,
  missingFields,
  normalizePhone,
  withPhoneFallback,
} from '../../src/core/orderExtraction.js';

const cities = rules.order.cities;
const required = requiredFields('wood');

describe('normalizePhone', () => {
  it.each([
    ['03001234567', '923001234567'],
    ['0300-1234567', '923001234567'],
    ['0300 1234567', '923001234567'],
    ['+92 300 1234567', '923001234567'],
    ['923001234567', '923001234567'],
    ['00923001234567', '923001234567'],
    ['3001234567', '923001234567'],
  ])('%s -> %s', (raw, out) => {
    expect(normalizePhone(raw)).toBe(out);
  });
  it.each([['12345'], ['0421234567'], ['0300123456'], ['abc']])('rejects %s', (raw) => {
    expect(normalizePhone(raw)).toBeUndefined();
  });
});

describe('fromModelOrder', () => {
  it('maps different key names onto our fields', () => {
    expect(
      fromModelOrder({
        customer_name: 'Ayesha Khan',
        'Phone Number': '0301 2345678',
        City: 'Karachi',
        full_address: 'House 12, Block 5',
        qty: '2 bottles',
        product_name: 'Aloe Vera Gel',
        notes: 'ignored',
      }),
    ).toEqual({
      name: 'Ayesha Khan',
      phone: '923012345678',
      phone_source: 'customer',
      city: 'Karachi',
      address: 'House 12, Block 5',
      quantity: 2,
      product: 'Aloe Vera Gel',
    });
  });

  it('ignores empty / placeholder values and bad quantities', () => {
    expect(fromModelOrder({ name: '', phone: 'N/A', city: null, quantity: 0, address: 'unknown' })).toEqual({});
    expect(fromModelOrder({ quantity: 5000 })).toEqual({});
    expect(fromModelOrder(undefined)).toEqual({});
  });

  it.each([['2-3'], ['2 or 3'], ['1.5'], ['2,3'], ['two']])('ambiguous quantity "%s" is left empty, never guessed', (qty) => {
    expect(fromModelOrder({ quantity: qty }).quantity).toBeUndefined();
  });

  it('accepts clean quantities', () => {
    expect(fromModelOrder({ quantity: '2 bottles' }).quantity).toBe(2);
    expect(fromModelOrder({ quantity: ' 3 ' }).quantity).toBe(3);
    expect(fromModelOrder({ quantity: '2 بوتل' }).quantity).toBe(2);
  });

  // Found in the live test run (M4, O1): Gemini nested the product with its quantity.
  it('reads a nested product object (quantity inside it)', () => {
    expect(fromModelOrder({ name: 'Bilal', product: { product: 'Aloe Vera Gel 150g', quantity: 1 } })).toEqual({
      name: 'Bilal',
      product: 'Aloe Vera Gel 150g',
      quantity: 1,
    });
  });

  it('reads an item list, totals the quantity, and lets a top-level quantity win', () => {
    expect(fromModelOrder({ items: [{ name: 'Hair Oil', qty: 2 }, { product_name: 'Serum', quantity: '1' }] })).toEqual({
      product: 'Hair Oil x2, Serum x1',
      quantity: 3,
    });
    expect(fromModelOrder({ quantity: 5, product: { name: 'Hair Oil', quantity: 2 } }).quantity).toBe(5);
    expect(fromModelOrder({ items: [{ name: 'Hair Oil' }, { name: 'Serum', qty: 1 }] })).toEqual({
      product: 'Hair Oil, Serum x1',
    });
  });

  it('joins a product list', () => {
    expect(fromModelOrder({ items: ['Hair Oil', 'Serum'] }).product).toBe('Hair Oil, Serum');
  });
});

describe('fromCustomerText', () => {
  it('finds phone, city and quantity in what the customer typed', () => {
    expect(fromCustomerText(['Bilal, 0321-4567890', 'Islamabad, House 7. 2 bottles'], cities)).toEqual({
      phone: '923214567890',
      phone_source: 'customer',
      city: 'Islamabad',
      quantity: 2,
    });
  });
  it('uses the last city mentioned and does not match inside other words', () => {
    expect(fromCustomerText(['Lahore Road, Karachi'], cities).city).toBe('Karachi');
    expect(fromCustomerText(['Multanwala street'], cities).city).toBeUndefined();
  });
  it('does not mistake house numbers or prices for a phone or quantity', () => {
    expect(fromCustomerText(['House 12, Street 3, price 1450?'], cities)).toEqual({});
  });
  it('never takes a phone from inside a longer number (CNIC, order id)', () => {
    expect(fromCustomerText(['CNIC 3520212345671'], cities).phone).toBeUndefined();
    expect(fromCustomerText(['order #9203001234567890'], cities).phone).toBeUndefined();
  });

  it('ignores questions, and the last mention wins', () => {
    expect(fromCustomerText(['Lahore delivery kitne din?'], cities)).toEqual({});
    expect(fromCustomerText(['2 bottles', 'nahi, 3 bottles kar dein'], cities).quantity).toBe(3);
  });

  it('reads "qty: 3" and Urdu units', () => {
    expect(fromCustomerText(['qty: 3'], cities).quantity).toBe(3);
    expect(fromCustomerText(['2 بوتل چاہیے'], cities).quantity).toBe(2);
  });
});

describe('merging across turns', () => {
  it('newer values win, empty values never erase, inputs are not changed', () => {
    const turn1 = { name: 'Sana' };
    const turn2 = { phone: '923001234567', city: 'Lahore' };
    const turn3 = { city: 'Karachi', quantity: 2 };
    const merged = mergeDrafts(turn1, turn2, turn3, { name: undefined });
    expect(merged).toEqual({ name: 'Sana', phone: '923001234567', city: 'Karachi', quantity: 2 });
    expect(turn1).toEqual({ name: 'Sana' });
  });

  it('phone falls back to the WhatsApp number, only if missing', () => {
    expect(withPhoneFallback({ name: 'A' }, '923009998877')).toEqual({
      name: 'A',
      phone: '923009998877',
      phone_source: 'whatsapp',
    });
    expect(withPhoneFallback({ phone: '923001111111' }, '923009998877').phone).toBe('923001111111');
  });

  it('lists missing required fields', () => {
    expect(missingFields({ name: 'A', phone: '92300', city: 'Lahore' }, required)).toEqual(['address', 'quantity']);
    expect(isEmptyDraft({})).toBe(true);
    expect(isEmptyDraft({ city: 'Lahore' })).toBe(false);
  });
});
