/**
 * Order sheet as a CSV file (SHEETS_PROVIDER=csv). Opens in Excel and Google Sheets.
 *  - Written with a UTF-8 BOM so Excel shows Urdu names correctly.
 *  - Customer text that starts with = + - @ (or a tab/CR) is prefixed with ' so it can never
 *    run as a spreadsheet formula (CSV injection).
 *  - The first column is the order id; hasOrder() lets the writer skip an order already appended.
 * One writer at a time (the sheet writer runs orders one by one in a single process).
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { OrderRow, SheetsProvider } from './types.js';

const BOM = '\uFEFF';
export const CSV_HEADER = [
  'order_id',
  'date',
  'name',
  'phone',
  'city',
  'address',
  'product',
  'quantity',
  'source',
  'ad_id',
  'handled_by',
] as const;

const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell: formula-safe, quoted when it contains a comma, quote or line break. */
export function csvCell(value: string | number | null): string {
  // One sheet row = one line: line breaks in customer text become spaces, so a line inside a
  // cell can never look like another order's row (hasOrder matches line starts).
  let text = value === null ? '' : String(value).replace(/[\r\n]+/g, ' ');
  if (typeof value === 'string' && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(row: OrderRow): string {
  const cells = [
    row.orderId,
    row.date,
    row.name,
    row.phone,
    row.city,
    row.address,
    row.product,
    row.quantity,
    row.source,
    row.adId,
    row.handledBy,
  ];
  return `${cells.map(csvCell).join(',')}\r\n`;
}

async function readOrEmpty(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export class CsvSheetsProvider implements SheetsProvider {
  constructor(private readonly path: string) {}

  async hasOrder(orderId: number): Promise<boolean> {
    const content = await readOrEmpty(this.path);
    if (!content) return false;
    const prefix = `${orderId},`;
    // Only complete lines count: a row cut off by a crash mid-write (no line break yet) is
    // ignored, so that order is appended again in full.
    const complete = content.split(/\n/).slice(0, -1);
    return complete.some((line) => line.replace(BOM, '').startsWith(prefix));
  }

  async appendOrder(row: OrderRow): Promise<void> {
    const content = await readOrEmpty(this.path);
    let out = csvLine(row);
    if (content === null || content.length === 0) {
      await mkdir(dirname(this.path), { recursive: true });
      out = `${BOM}${CSV_HEADER.join(',')}\r\n${out}`;
    } else if (!/\n$/.test(content)) {
      out = `\r\n${out}`; // file edited by hand without a final line break
    }
    await appendFile(this.path, out, 'utf8');
  }
}
