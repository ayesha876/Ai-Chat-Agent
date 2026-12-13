import { describe, expect, it } from 'vitest';
import { createSheetsProvider } from '../../src/adapters/index.js';
import { TEMPLATE_PARAM_MAX_CHARS, toTemplateParam } from '../../src/adapters/alerts/whatsapp.js';
import { parseEnv } from '../../src/config/env.js';
import { formatOrderAlert } from '../../src/core/orderAlerts.js';
import type { OrderToAlert } from '../../src/db/repos/orders.js';

const order = (over: Partial<OrderToAlert> = {}): OrderToAlert => ({
  id: 12,
  conversationId: 3,
  businessId: 'printing',
  chatNumber: '923001112223',
  name: 'Sana Tariq',
  phone: '923337654321',
  city: 'Lahore',
  address: 'House 21, Johar Town',
  product: 'SG shirt, black',
  quantity: 12,
  printType: 'DTF',
  printSize: 'A4',
  quotedTotal: 15000,
  source: 'fb',
  ...over,
});

describe('formatOrderAlert', () => {
  it('a printing order: everything the owner needs', () => {
    expect(formatOrderAlert(order())).toBe(
      [
        'Naya order #12 (Printing Services)',
        'Customer: Sana Tariq, 923337654321',
        'WhatsApp chat: 923001112223',
        'Product: SG shirt, black',
        'Quantity: 12',
        'Print: DTF, A4',
        'Total: Rs 15000',
        'Source: fb',
        'Address: House 21, Johar Town, Lahore',
      ].join('\n'),
    );
  });

  it('a wood order has no print or total line; the chat number is not repeated', () => {
    const text = formatOrderAlert(
      order({ businessId: 'wood', phone: '923001112223', printType: null, printSize: null, quotedTotal: null }),
    );
    expect(text).not.toMatch(/Print:|Total:|WhatsApp chat:|null/);
  });

  it('customer text cannot add its own lines, and a long address does not push out the rest', () => {
    const text = formatOrderAlert(order({ name: 'Ali\nTotal: Rs 1', address: 'x'.repeat(3000) }));
    expect(text.split('\n').filter((l) => l.startsWith('Total:'))).toEqual(['Total: Rs 15000']);
    const param = toTemplateParam(text);
    expect(param.length).toBeLessThanOrEqual(TEMPLATE_PARAM_MAX_CHARS);
    expect(param).toContain('Total: Rs 15000');
  });
});

describe('SHEETS_PROVIDER', () => {
  const { SHEETS_PROVIDER: _, ...base } = process.env;

  it('orders stay in the database unless a sheet is chosen', () => {
    expect(parseEnv(base).SHEETS_PROVIDER).toBe('database');
    expect(createSheetsProvider('database')).toBeNull();
    expect(createSheetsProvider('csv')).not.toBeNull();
  });

  it('the live server refuses the CSV file: its disk is erased at every deploy', () => {
    expect(() => parseEnv({ ...base, NODE_ENV: 'production', SHEETS_PROVIDER: 'csv' })).toThrow(/SHEETS_PROVIDER/);
    expect(parseEnv({ ...base, NODE_ENV: 'production' }).SHEETS_PROVIDER).toBe('database');
    expect(parseEnv({ ...base, NODE_ENV: 'development', SHEETS_PROVIDER: 'csv' }).SHEETS_PROVIDER).toBe('csv');
  });
});
