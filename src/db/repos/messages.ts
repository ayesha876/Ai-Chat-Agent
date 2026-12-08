/** Data access for messages. The UNIQUE wamid column is what deduplicates Meta retries. */
import type { BusinessId } from '../../business/ids.js';
import type { MediaInfo, Pricing } from '../../webhook/types.js';
import { type Db, pool } from '../pool.js';

export type Sender = 'customer' | 'ai' | 'owner';

export interface NewMessage {
  conversationId: number;
  wamid: string;
  direction: 'in' | 'out';
  sender: Sender;
  origin?: 'live' | 'history';
  type: string;
  body?: string;
  media?: MediaInfo;
  contextWamid?: string;
  raw?: unknown;
  sentAt: Date;
}

/** Inserts a message (with its chat's business). Returns false if this wamid was already stored (duplicate). */
export async function insertIfNew(m: NewMessage, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO messages
       (conversation_id, wamid, direction, sender, origin, type, body, media, context_wamid, raw, sent_at, business_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, (SELECT business_id FROM conversations WHERE id = $1))
     ON CONFLICT (wamid) DO NOTHING`,
    [
      m.conversationId,
      m.wamid,
      m.direction,
      m.sender,
      m.origin ?? 'live',
      m.type,
      m.body ?? null,
      m.media ?? null,
      m.contextWamid ?? null,
      m.raw === undefined ? null : JSON.stringify(m.raw),
      m.sentAt,
    ],
  );
  return rowCount === 1;
}

/** Arrived above the rate limit: stays stored, but is never given to the AI. */
export async function markOverLimit(wamid: string, db: Db = pool): Promise<void> {
  await db.query('UPDATE messages SET over_limit = true WHERE wamid = $1', [wamid]);
}

export interface HistoryMessage {
  sender: Sender;
  type: string;
  body: string | null;
  media: MediaInfo | null;
  sentAt: Date;
}

/**
 * Last `limit` messages of a conversation (customer, AI and owner, live and history sync), oldest first.
 * Meta timestamps have whole-second precision but our own sends have milliseconds, so order by the
 * second first and then by insert order (id); otherwise an owner message in the same second as an
 * AI reply could be sorted before it.
 * `businessId` limits it to that business's part of the chat (null = not routed yet); undefined = all.
 * Messages without a business (stored before routing, or by an older version) are always included.
 * `afterId` leaves out the messages that the chat's summary already covers.
 * Messages above the rate limit are left out.
 */
export async function recentForConversation(
  conversationId: number,
  limit: number,
  db: Db = pool,
  businessId?: BusinessId | null,
  afterId = 0,
): Promise<HistoryMessage[]> {
  const { rows } = await db.query<{
    sender: Sender;
    type: string;
    body: string | null;
    media: MediaInfo | null;
    sent_at: Date;
  }>(
    `SELECT sender, type, body, media, sent_at FROM (
       SELECT sender, type, body, media, sent_at, id FROM messages
        WHERE conversation_id = $1 AND id > $5 AND NOT over_limit AND ($3::boolean OR business_id IS NULL OR business_id = $4::text)
        ORDER BY date_trunc('second', sent_at) DESC, id DESC
        LIMIT $2
     ) recent ORDER BY date_trunc('second', sent_at) ASC, id ASC`,
    [conversationId, limit, businessId === undefined, businessId ?? null, afterId],
  );
  return rows.map((r) => ({ sender: r.sender, type: r.type, body: r.body, media: r.media, sentAt: r.sent_at }));
}

/**
 * The oldest `limit` messages after the chat's summary, in the order they were stored, with their ids.
 * Oldest first, so a summary never skips a message. Imported history is left out: its ids are newer than its messages.
 */
export async function notSummarized(
  conversationId: number,
  businessId: BusinessId,
  afterId: number,
  limit: number,
  db: Db = pool,
): Promise<(HistoryMessage & { id: number })[]> {
  const { rows } = await db.query<{
    id: string;
    sender: Sender;
    type: string;
    body: string | null;
    media: MediaInfo | null;
    sent_at: Date;
  }>(
    `SELECT id, sender, type, body, media, sent_at FROM messages
      WHERE conversation_id = $1 AND id > $2 AND origin = 'live' AND NOT over_limit
        AND (business_id IS NULL OR business_id = $3)
      ORDER BY id ASC LIMIT $4`,
    [conversationId, afterId, businessId, limit],
  );
  return rows.map((r) => ({ id: Number(r.id), sender: r.sender, type: r.type, body: r.body, media: r.media, sentAt: r.sent_at }));
}

/**
 * Newest live customer message that came after our last live AI/owner message, i.e. one
 * nobody answered yet. Ordered by insert id (arrival order), so equal-second timestamps
 * cannot mislead it; history-sync rows are ignored.
 */
export async function lastUnansweredCustomerWamid(conversationId: number, db: Db = pool): Promise<string | null> {
  const { rows } = await db.query<{ wamid: string }>(
    `SELECT wamid FROM messages
      WHERE conversation_id = $1 AND sender = 'customer' AND origin = 'live' AND NOT over_limit
        AND id > COALESCE((SELECT max(id) FROM messages
                            WHERE conversation_id = $1 AND sender <> 'customer' AND origin = 'live'), 0)
      ORDER BY id DESC LIMIT 1`,
    [conversationId],
  );
  return rows[0]?.wamid ?? null;
}

export interface AppliedStatus {
  conversationId: number;
  sender: Sender;
  /** True only the first time this message is reported failed (alert once). */
  becameFailed: boolean;
}

/**
 * Status ordering so a late "delivered" never overwrites "read".
 * "failed" always wins; pricing is kept from whichever status carried it.
 * Returns the message it applied to, or null if this wamid is not stored (yet).
 */
export async function applyStatus(
  wamid: string,
  status: string,
  pricing: Pricing | undefined,
  db: Db = pool,
): Promise<AppliedStatus | null> {
  const { rows } = await db.query<{ conversation_id: string; sender: Sender; old_status: string | null; new_status: string | null }>(
    `WITH old AS (SELECT id, delivery_status AS old_status FROM messages WHERE wamid = $1 FOR UPDATE)
     UPDATE messages m SET
       delivery_status = CASE
         WHEN $2::text = 'failed' THEN 'failed'
         WHEN m.delivery_status = 'failed' THEN m.delivery_status
         WHEN COALESCE(array_position(ARRAY['sent','delivered','read','played'], m.delivery_status), 0)
              >= COALESCE(array_position(ARRAY['sent','delivered','read','played'], $2::text), 0)
           THEN m.delivery_status
         ELSE $2::text
       END,
       pricing = COALESCE($3::jsonb, m.pricing)
     FROM old
     WHERE m.id = old.id
     RETURNING m.conversation_id, m.sender, old.old_status, m.delivery_status AS new_status`,
    [wamid, status, pricing ?? null],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    conversationId: Number(r.conversation_id),
    sender: r.sender,
    becameFailed: r.new_status === 'failed' && r.old_status !== 'failed',
  };
}

/** True if the AI already sent at least one message in this chat (a customer from before Phase 5B). */
export async function hasAiMessage(conversationId: number, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    "SELECT 1 FROM messages WHERE conversation_id = $1 AND sender = 'ai' LIMIT 1",
    [conversationId],
  );
  return (rowCount ?? 0) > 0;
}
