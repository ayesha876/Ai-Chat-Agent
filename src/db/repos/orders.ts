/** Completed orders: the outbox of the owner alerts and the sheet writer, and the figures for admin commands. */
import type { BusinessId } from '../../business/ids.js';
import type { EntrySource } from '../../core/entrySource.js';
import type { OrderDraft } from '../../core/orderExtraction.js';
import { type Db, pool } from '../pool.js';

export type SheetStatus = 'pending' | 'written' | 'failed';

export interface NewOrder {
  conversationId: number;
  businessId: BusinessId | null;
  replyWamid: string;
  order: OrderDraft;
  source: EntrySource;
  adId: string | null;
  handledBy: 'ai' | 'owner';
}

export interface Order {
  id: number;
  conversationId: number;
  name: string | null;
  phone: string | null;
  city: string | null;
  address: string | null;
  product: string | null;
  quantity: number | null;
  printType: string | null;
  printSize: string | null;
  quotedTotal: number | null;
  source: string;
  adId: string | null;
  handledBy: 'ai' | 'owner';
  sheetStatus: SheetStatus;
  sheetAttempts: number;
  createdAt: Date;
}

interface Row {
  id: string;
  conversation_id: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  address: string | null;
  product: string | null;
  quantity: number | null;
  print_type: string | null;
  print_size: string | null;
  quoted_total: string | null;
  source: string;
  ad_id: string | null;
  handled_by: 'ai' | 'owner';
  sheet_status: SheetStatus;
  sheet_attempts: number;
  created_at: Date;
}

const toOrder = (r: Row): Order => ({
  id: Number(r.id),
  conversationId: Number(r.conversation_id),
  name: r.name,
  phone: r.phone,
  city: r.city,
  address: r.address,
  product: r.product,
  quantity: r.quantity,
  printType: r.print_type,
  printSize: r.print_size,
  quotedTotal: r.quoted_total === null ? null : Number(r.quoted_total),
  source: r.source,
  adId: r.ad_id,
  handledBy: r.handled_by,
  sheetStatus: r.sheet_status,
  sheetAttempts: r.sheet_attempts,
  createdAt: r.created_at,
});

/** Inserts a pending order. Returns its id, or null if this confirmation already has one (replay). */
export async function insertPending(o: NewOrder, db: Db = pool): Promise<number | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO orders (conversation_id, reply_wamid, name, phone, phone_source, city, address, product,
                         quantity, source, ad_id, handled_by, business_id, print_type, print_size, quoted_total)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (reply_wamid) DO NOTHING
     RETURNING id`,
    [
      o.conversationId,
      o.replyWamid,
      o.order.name ?? null,
      o.order.phone ?? null,
      o.order.phone_source ?? null,
      o.order.city ?? null,
      o.order.address ?? null,
      o.order.product ?? null,
      o.order.quantity ?? null,
      o.source,
      o.adId,
      o.handledBy,
      o.businessId,
      o.order.print_type ?? null,
      o.order.print_size ?? null,
      o.order.quoted_total ?? null,
    ],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

/** Pending orders whose next attempt is due, oldest first. */
export async function duePending(now: Date, limit: number, db: Db = pool): Promise<Order[]> {
  const { rows } = await db.query<Row>(
    `SELECT * FROM orders WHERE sheet_status = 'pending' AND next_attempt_at <= $1 ORDER BY id LIMIT $2`,
    [now, limit],
  );
  return rows.map(toOrder);
}

export async function markWritten(id: number, db: Db = pool): Promise<void> {
  await db.query(
    `UPDATE orders SET sheet_status = 'written', written_at = now(), last_error = NULL WHERE id = $1`,
    [id],
  );
}

/**
 * Records a failed sheet write: counts the attempt and schedules the next one, or marks the
 * order failed once `maxAttempts` is reached. Returns the new status.
 */
export async function recordFailure(
  id: number,
  error: string,
  nextAttemptAt: Date,
  maxAttempts: number,
  db: Db = pool,
): Promise<SheetStatus> {
  const { rows } = await db.query<{ sheet_status: SheetStatus }>(
    `UPDATE orders
        SET sheet_attempts = sheet_attempts + 1,
            sheet_status = CASE WHEN sheet_attempts + 1 >= $4 THEN 'failed' ELSE 'pending' END,
            next_attempt_at = $3, last_error = $2
      WHERE id = $1
      RETURNING sheet_status`,
    [id, error.slice(0, 1000), nextAttemptAt, maxAttempts],
  );
  return rows[0]?.sheet_status ?? 'failed';
}

export interface OrderToAlert
  extends Pick<
    Order,
    | 'id' | 'conversationId' | 'name' | 'phone' | 'city' | 'address' | 'product' | 'quantity'
    | 'printType' | 'printSize' | 'quotedTotal' | 'source'
  > {
  businessId: BusinessId | null;
  /** WhatsApp number of the chat (the order's phone number can be another one). */
  chatNumber: string;
}

/**
 * Takes the oldest order whose owner alert is due and schedules the next try (30s, 1m, 2m ... 32m),
 * so two servers never send the same alert at once. markAlerted() ends the tries.
 */
export async function claimDueAlert(now: Date, db: Db = pool): Promise<OrderToAlert | null> {
  const { rows } = await db.query<Row & { business_id: BusinessId | null; wa_id: string }>(
    `UPDATE orders o
        SET alert_attempts = o.alert_attempts + 1,
            next_alert_at = $1::timestamptz + interval '30 seconds' * power(2, LEAST(o.alert_attempts, 6))
       FROM conversations c
      WHERE c.id = o.conversation_id
        AND o.id = (SELECT id FROM orders
                     WHERE owner_alerted_at IS NULL AND next_alert_at <= $1
                     ORDER BY id LIMIT 1
                       FOR UPDATE SKIP LOCKED)
      RETURNING o.*, c.wa_id`,
    [now],
  );
  const row = rows[0];
  return row ? { ...toOrder(row), businessId: row.business_id, chatNumber: row.wa_id } : null;
}

export async function markAlerted(id: number, db: Db = pool): Promise<void> {
  await db.query('UPDATE orders SET owner_alerted_at = now() WHERE id = $1', [id]);
}

export interface OrderCount {
  businessId: BusinessId | null;
  orders: number;
  pieces: number;
}

/** Orders completed since local midnight of `now` in `timeZone`: count and pieces per business. */
export async function completedToday(
  now: Date,
  timeZone: string,
  db: Db = pool,
): Promise<OrderCount[]> {
  const { rows } = await db.query<OrderCount>(
    `SELECT business_id AS "businessId", count(*)::int AS orders, COALESCE(sum(quantity), 0)::int AS pieces
       FROM orders
      WHERE created_at >= (date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2)
        AND created_at <= $1::timestamptz
      GROUP BY business_id
      ORDER BY business_id`,
    [now, timeZone],
  );
  return rows;
}

/** When this chat's most recent order was completed, or null. */
export async function lastCompletedAt(conversationId: number, db: Db = pool): Promise<Date | null> {
  const { rows } = await db.query<{ created_at: Date }>(
    'SELECT created_at FROM orders WHERE conversation_id = $1 ORDER BY id DESC LIMIT 1',
    [conversationId],
  );
  return rows[0]?.created_at ?? null;
}
