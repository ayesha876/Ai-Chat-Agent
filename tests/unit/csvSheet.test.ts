import type { Order } from '../../src/db/repos/orders.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CSV_HEADER, CsvSheetsProvider, csvCell, csvLine } from '../../src/adapters/sheets/csv.js';
import type { OrderRow } from '../../src/adapters/sheets/types.js';
import { retryDelayMs, sheetDate, toSheetRow } from '../../src/core/sheetWriter.js';

const row = (over: Partial<OrderRow> = {}): OrderRow => ({
  orderId: 7,
  date: '2026-11-07 14:05',
  name: 'Sana Tariq',
  phone: '923337654321',
  city: 'Lahore',
  address: 'House 21, Street 4, Johar Town',
  product: 'Hair Oil',
  quantity: 2,
  source: 'meta_ad',
  adId: '120000001',
  handledBy: 'ai',
  ...over,
});

describe('csvCell', () => {
  it('plain values are left as they are', () => {
    expect(csvCell('Lahore')).toBe('Lahore');
    expect(csvCell(2)).toBe('2');
    expect(csvCell(null)).toBe('');
  });

  it('quotes commas, quotes and line breaks', () => {
    expect(csvCell('House 21, Street 4')).toBe('"House 21, Street 4"');
    expect(csvCell('the "best" oil')).toBe('"the ""best"" oil"');
    expect(csvCell('line1\nline2')).toBe('line1 line2'); // one row = one line
    expect(csvCell('a,\r\n57,b')).toBe('"a, 57,b"');
  });

  it('customer text can never become a spreadsheet formula', () => {
    expect(csvCell('=HYPERLINK("http://x","click")')).toBe('"\'=HYPERLINK(""http://x"",""click"")"');
    expect(csvCell('+923001234567')).toBe("'+923001234567");
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell(-1)).toBe('-1'); // numbers we produce ourselves are safe
  });

  it('a full line keeps the column order of the header', () => {
    expect(CSV_HEADER).toEqual([
      'order_id', 'date', 'name', 'phone', 'city', 'address', 'product', 'quantity', 'source', 'ad_id', 'handled_by',
    ]);
    expect(csvLine(row())).toBe(
      '7,2026-11-07 14:05,Sana Tariq,923337654321,Lahore,"House 21, Street 4, Johar Town",Hair Oil,2,meta_ad,120000001,ai\r\n',
    );
    expect(csvLine(row({ quantity: null, adId: '' }))).toContain(',Hair Oil,,meta_ad,,ai');
  });
});

describe('CsvSheetsProvider', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'csv-sheet-'));
    path = join(dir, 'sub', 'orders.csv');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the file (and folder) with a BOM + header once, then appends rows', async () => {
    const sheet = new CsvSheetsProvider(path);
    await sheet.appendOrder(row({ orderId: 1 }));
    await sheet.appendOrder(row({ orderId: 2, name: 'ثنا طارق' }));
    const content = await readFile(path, 'utf8');
    expect(content.startsWith('\uFEFForder_id,date,')).toBe(true);
    const lines = content.replace('\uFEFF', '').trimEnd().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('ثنا طارق');
  });

  it('hasOrder finds an id only as the first column, never inside other data', async () => {
    const sheet = new CsvSheetsProvider(path);
    expect(await sheet.hasOrder(1)).toBe(false); // no file yet
    await sheet.appendOrder(row({ orderId: 12, quantity: 1 }));
    expect(await sheet.hasOrder(12)).toBe(true);
    expect(await sheet.hasOrder(1)).toBe(false);
    expect(await sheet.hasOrder(2)).toBe(false);
  });

  it('an address with a line break cannot fake another order id', async () => {
    const sheet = new CsvSheetsProvider(path);
    await sheet.appendOrder(row({ orderId: 1, address: 'House 1\n57,fake' }));
    expect(await sheet.hasOrder(57)).toBe(false);
  });

  it('a row cut off mid-write (no line break) does not count as written', async () => {
    const sheet = new CsvSheetsProvider(path);
    await sheet.appendOrder(row({ orderId: 1 }));
    await writeFile(path, `${await readFile(path, 'utf8')}58,2026-11-07`, 'utf8'); // crash mid-append
    expect(await sheet.hasOrder(58)).toBe(false);
    await sheet.appendOrder(row({ orderId: 58 }));
    expect(await sheet.hasOrder(58)).toBe(true);
  });

  it('a file edited by hand without a final line break still gets a clean new row', async () => {
    const flat = join(dir, 'orders.csv');
    await writeFile(flat, `\uFEFF${CSV_HEADER.join(',')}`, 'utf8');
    const sheet = new CsvSheetsProvider(flat);
    await sheet.appendOrder(row({ orderId: 3 }));
    const lines = (await readFile(flat, 'utf8')).trimEnd().split(/\r\n/);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.startsWith('3,')).toBe(true);
  });
});

const EMPTY_ORDER: Order = {
  id: 9,
  conversationId: 1,
  name: null,
  phone: '923001234567',
  city: null,
  address: null,
  product: null,
  quantity: null,
  printType: null,
  printSize: null,
  quotedTotal: null,
  source: 'organic',
  adId: null,
  handledBy: 'ai',
  sheetStatus: 'pending',
  sheetAttempts: 0,
  createdAt: new Date('2026-11-07T09:05:00Z'),
};

describe('sheet rows', () => {
  it('date is local time in the business time zone', () => {
    expect(sheetDate(new Date('2026-11-07T09:05:00Z'), 'Asia/Karachi')).toBe('2026-11-07 14:05');
    expect(sheetDate(new Date('2026-11-06T20:30:00Z'), 'Asia/Karachi')).toBe('2026-11-07 01:30');
  });

  it('printing details follow the product name', () => {
    const order = { ...EMPTY_ORDER, product: 'SG shirt, black', printType: 'dtf', printSize: '10x10 in', quotedTotal: 15000 };
    expect(toSheetRow(order).product).toBe('SG shirt, black, dtf, 10x10 in, total Rs 15000');
    expect(toSheetRow({ ...EMPTY_ORDER, product: 'P-09 18x18' }).product).toBe('P-09 18x18');
  });

  it('missing fields become empty cells', () => {
    const r = toSheetRow(EMPTY_ORDER);
    expect(r).toMatchObject({ orderId: 9, name: '', city: '', adId: '', quantity: null, phone: '923001234567' });
  });

  it('retry delay doubles: 30s, 1m, 2m, 4m', () => {
    expect([0, 1, 2, 3].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(retryDelayMs(50)).toBe(30_000 * 64); // capped at 32 min
  });
});
