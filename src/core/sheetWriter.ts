/**
 * Sheet writer (Phase 6): appends pending orders (the `orders` outbox) to the order sheet.
 *  - Without a sheet (SHEETS_PROVIDER=database) nothing runs: the orders stay in the database, pending,
 *    so a sheet connected later gets all of them.
 *  - Oldest first, one at a time, so the sheet keeps order and a slow sheet never blocks replies.
 *  - An order already in the sheet (crash between "appended" and "marked written") is not
 *    appended again: the sheet is checked by order id first.
 *  - A failure is retried with a growing delay; after MAX_ATTEMPTS the order is marked failed
 *    and the owner gets the full order details, so it is never lost silently.
 */
import type { Adapters } from '../adapters/index.js';
import type { OrderRow, SheetsProvider } from '../adapters/sheets/types.js';
import { rules } from '../config/rules.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import * as ordersRepo from '../db/repos/orders.js';
import type { Order } from '../db/repos/orders.js';
import { logger } from '../logger.js';

export const SHEET_POLL_MS = 5000;
export const MAX_ATTEMPTS = 5;
export const RETRY_BASE_MS = 30_000;
const BATCH = 20;
/** Backoff stops growing at 30s * 2^6 = 32 min (only reached while the owner alert keeps failing). */
const MAX_BACKOFF_STEP = 6;

/** 30s, 1m, 2m, 4m, ... after the 1st, 2nd, 3rd, 4th failure. */
export const retryDelayMs = (failuresSoFar: number) => RETRY_BASE_MS * 2 ** Math.min(failuresSoFar, MAX_BACKOFF_STEP);

/** "2026-11-07 14:05" in the business time zone. */
export function sheetDate(d: Date, timeZone: string = rules.admin.timezone): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/** The sheet has no printing columns: a printing order's details follow the product name. */
function productText(o: Order): string {
  const total = o.quotedTotal === null ? null : `total Rs ${o.quotedTotal}`;
  return [o.product, o.printType, o.printSize, total].filter(Boolean).join(', ');
}

export function toSheetRow(o: Order): OrderRow {
  return {
    orderId: o.id,
    date: sheetDate(o.createdAt),
    name: o.name ?? '',
    phone: o.phone ?? '',
    city: o.city ?? '',
    address: o.address ?? '',
    product: productText(o),
    quantity: o.quantity,
    source: o.source,
    adId: o.adId ?? '',
    handledBy: o.handledBy,
  };
}

/** Tells the owner to add the order by hand. Returns false if the alert could not be sent. */
async function alertFailed(adapters: Adapters, o: Order, error: string): Promise<boolean> {
  const r = toSheetRow(o);
  const details = `${r.name}, ${r.phone}, ${r.city}, ${r.address}, ${r.product} x${r.quantity ?? '?'}`;
  try {
    await adapters.alerts.sendText(`Order #${o.id} could not be written to the sheet (${error}). Please add it by hand: ${details}`);
    return true;
  } catch (err) {
    logger.error({ err, orderId: o.id }, 'sheet failure alert failed');
    return false;
  }
}

/**
 * Last attempt failed: alert the owner FIRST, and only mark the order failed once the owner
 * was told. If the alert fails too, the order stays pending and both are tried again later.
 */
async function giveUpOrRetry(adapters: Adapters, o: Order, error: string, next: Date): Promise<ordersRepo.SheetStatus> {
  if (o.sheetAttempts + 1 < MAX_ATTEMPTS) return ordersRepo.recordFailure(o.id, error, next, MAX_ATTEMPTS);
  const told = await alertFailed(adapters, o, error);
  if (!told) return ordersRepo.recordFailure(o.id, `${error} (owner alert failed too)`, next, Number.MAX_SAFE_INTEGER);
  return ordersRepo.recordFailure(o.id, error, next, MAX_ATTEMPTS);
}

/** Writes one order. Returns true if it is now in the sheet. Never throws. */
async function writeOne(adapters: Adapters, sheets: SheetsProvider, o: Order, now: Date): Promise<boolean> {
  try {
    const already = await sheets.hasOrder(o.id);
    if (!already) await sheets.appendOrder(toSheetRow(o));
    await ordersRepo.markWritten(o.id);
    await logEventSafe('order_written', o.conversationId, { orderId: o.id, alreadyInSheet: already });
    return true;
  } catch (err) {
    const error = (err as Error).message;
    logger.error({ err, orderId: o.id }, 'order sheet write failed');
    try {
      const next = new Date(now.getTime() + retryDelayMs(o.sheetAttempts));
      const status = await giveUpOrRetry(adapters, o, error, next);
      await logEventSafe(status === 'failed' ? 'order_sheet_failed' : 'order_sheet_retry', o.conversationId, {
        orderId: o.id,
        attempt: o.sheetAttempts + 1,
        error,
      });
    } catch (e) {
      // DB down too: the order stays pending and is retried on the next poll.
      logger.error({ err: e, orderId: o.id }, 'could not record sheet failure');
    }
    return false;
  }
}

/** Writes every due pending order. Returns how many reached the sheet. Tests pass `now`. */
export async function writePendingOrders(adapters: Adapters, now: Date = new Date()): Promise<number> {
  const { sheets } = adapters;
  if (!sheets) return 0;
  let written = 0;
  for (const o of await ordersRepo.duePending(now, BATCH)) {
    if (await writeOne(adapters, sheets, o, now)) written++;
  }
  return written;
}

/** Starts polling. Returns a stop function (used on shutdown). */
export function startSheetWriter(adapters: Adapters, intervalMs = SHEET_POLL_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    writePendingOrders(adapters)
      .catch((err: unknown) => logger.error({ err }, 'sheet writer poll failed'))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
