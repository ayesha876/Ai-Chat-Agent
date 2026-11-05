/** Data access for conversations (one row per customer chat). Pass a transaction client as `db` when needed. */
import type { EntrySource } from '../../core/entrySource.js';
import type { Referral } from '../../webhook/types.js';
import { type Db, pool } from '../pool.js';

export type Mode = 'ai' | 'human';

export interface Conversation {
  id: number;
  waId: string;
  customerName: string | null;
  mode: Mode;
  modeReason: string | null;
  entrySource: EntrySource;
  referral: Referral | null;
  freeWindowExpiresAt: Date | null;
  serviceWindowExpiresAt: Date | null;
  lastCustomerMsgAt: Date | null;
  lastOwnerMsgAt: Date | null;
}

interface Row {
  id: string;
  wa_id: string;
  customer_name: string | null;
  mode: Mode;
  mode_reason: string | null;
  entry_source: EntrySource;
  referral: Referral | null;
  free_window_expires_at: Date | null;
  service_window_expires_at: Date | null;
  last_customer_msg_at: Date | null;
  last_owner_msg_at: Date | null;
}

function toConversation(r: Row): Conversation {
  return {
    id: Number(r.id),
    waId: r.wa_id,
    customerName: r.customer_name,
    mode: r.mode,
    modeReason: r.mode_reason,
    entrySource: r.entry_source,
    referral: r.referral,
    freeWindowExpiresAt: r.free_window_expires_at,
    serviceWindowExpiresAt: r.service_window_expires_at,
    lastCustomerMsgAt: r.last_customer_msg_at,
    lastOwnerMsgAt: r.last_owner_msg_at,
  };
}

/** Creates or refreshes a conversation when the customer sends a message (opens the 24h window). */
export async function upsertOnCustomerMessage(
  waId: string,
  name: string | undefined,
  at: Date,
  db: Db = pool,
): Promise<Conversation> {
  const { rows } = await db.query<Row>(
    `INSERT INTO conversations (wa_id, customer_name, last_customer_msg_at, service_window_expires_at)
     VALUES ($1, $2, $3, $3::timestamptz + interval '24 hours')
     ON CONFLICT (wa_id) DO UPDATE SET
       customer_name = COALESCE(EXCLUDED.customer_name, conversations.customer_name),
       last_customer_msg_at = GREATEST(conversations.last_customer_msg_at, EXCLUDED.last_customer_msg_at),
       service_window_expires_at = GREATEST(conversations.service_window_expires_at, EXCLUDED.service_window_expires_at),
       updated_at = now()
     RETURNING *`,
    [waId, name ?? null, at],
  );
  return toConversation(rows[0] as Row);
}

/** Gets or creates a conversation without touching customer-window fields (echoes, history). */
export async function ensure(waId: string, db: Db = pool): Promise<Conversation> {
  const { rows } = await db.query<Row>(
    `INSERT INTO conversations (wa_id) VALUES ($1)
     ON CONFLICT (wa_id) DO UPDATE SET updated_at = conversations.updated_at
     RETURNING *`,
    [waId],
  );
  return toConversation(rows[0] as Row);
}

export async function findByWaId(waId: string, db: Db = pool): Promise<Conversation | null> {
  const { rows } = await db.query<Row>('SELECT * FROM conversations WHERE wa_id = $1', [waId]);
  return rows[0] ? toConversation(rows[0]) : null;
}

export async function findById(id: number, db: Db = pool): Promise<Conversation | null> {
  const { rows } = await db.query<Row>('SELECT * FROM conversations WHERE id = $1', [id]);
  return rows[0] ? toConversation(rows[0]) : null;
}

export async function setReferral(
  id: number,
  source: EntrySource,
  referral: Referral,
  freeWindowExpiresAt: Date | null,
  db: Db = pool,
): Promise<void> {
  await db.query(
    `UPDATE conversations
       SET entry_source = $2, referral = $3,
           free_window_expires_at = COALESCE($4::timestamptz, free_window_expires_at),
           updated_at = now()
     WHERE id = $1`,
    [id, source, referral, freeWindowExpiresAt],
  );
}

/** Sets the mode and returns the previous mode (null if the conversation does not exist). */
export async function setMode(id: number, mode: Mode, reason: string, db: Db = pool): Promise<Mode | null> {
  const { rows } = await db.query<{ old_mode: Mode }>(
    `WITH old AS (SELECT id, mode AS old_mode FROM conversations WHERE id = $1 FOR UPDATE)
     UPDATE conversations c
        SET mode = $2, mode_reason = $3, mode_changed_at = now(), updated_at = now()
       FROM old
      WHERE c.id = old.id
     RETURNING old.old_mode`,
    [id, mode, reason],
  );
  return rows[0]?.old_mode ?? null;
}

/**
 * AI -> owner handoff: switches to human ONLY if the AI still has the chat, so an
 * existing owner takeover (and its reason) is never overwritten. True if it switched.
 */
export async function handOffIfAi(id: number, reason: string, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE conversations
        SET mode = 'human', mode_reason = $2, mode_changed_at = now(), updated_at = now()
      WHERE id = $1 AND mode = 'ai'`,
    [id, reason],
  );
  return rowCount === 1;
}

/**
 * The order being collected in this chat, or null. A draft untouched for `maxAgeHours`
 * is treated as abandoned, so a customer returning weeks later starts a fresh order.
 */
export async function getOrderDraft(id: number, maxAgeHours: number, db: Db = pool): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query<{ order_draft: Record<string, unknown> | null }>(
    `SELECT order_draft FROM conversations
      WHERE id = $1 AND order_draft_updated_at > now() - make_interval(hours => $2)`,
    [id, maxAgeHours],
  );
  return rows[0]?.order_draft ?? null;
}

/** Saves (or clears, with null) the order being collected in this chat. */
export async function setOrderDraft(id: number, draft: object | null, db: Db = pool): Promise<void> {
  await db.query(
    `UPDATE conversations
        SET order_draft = $2, order_draft_updated_at = CASE WHEN $2::jsonb IS NULL THEN NULL ELSE now() END,
            updated_at = now()
      WHERE id = $1`,
    [id, draft === null ? null : JSON.stringify(draft)],
  );
}

export async function touchOwnerMessage(id: number, at: Date, db: Db = pool): Promise<void> {
  await db.query(
    `UPDATE conversations
        SET last_owner_msg_at = GREATEST(last_owner_msg_at, $2::timestamptz), updated_at = now()
      WHERE id = $1`,
    [id, at],
  );
}
