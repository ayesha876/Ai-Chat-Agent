/** Data access for conversations (one row per customer chat). Pass a transaction client as `db` when needed. */
import type { BusinessId } from '../../business/ids.js';
import type { EntrySource } from '../../core/entrySource.js';
import type { Referral } from '../../webhook/types.js';
import { type Db, pool } from '../pool.js';

export type Mode = 'ai' | 'human';

export interface Conversation {
  id: number;
  waId: string;
  /** null = not routed to a business yet. */
  businessId: BusinessId | null;
  businessAskedAt: Date | null;
  customerName: string | null;
  mode: Mode;
  modeReason: string | null;
  entrySource: EntrySource;
  referral: Referral | null;
  freeWindowExpiresAt: Date | null;
  serviceWindowExpiresAt: Date | null;
  lastCustomerMsgAt: Date | null;
  lastOwnerMsgAt: Date | null;
  /** Summary of the messages up to `summaryUntilId` (businesses with a price calculator only). */
  summary: string | null;
  summaryUntilId: number;
}

interface Row {
  id: string;
  wa_id: string;
  business_id: BusinessId | null;
  business_asked_at: Date | null;
  customer_name: string | null;
  mode: Mode;
  mode_reason: string | null;
  entry_source: EntrySource;
  referral: Referral | null;
  free_window_expires_at: Date | null;
  service_window_expires_at: Date | null;
  last_customer_msg_at: Date | null;
  last_owner_msg_at: Date | null;
  summary: string | null;
  summary_until_id: string | null;
}

function toConversation(r: Row): Conversation {
  return {
    id: Number(r.id),
    waId: r.wa_id,
    businessId: r.business_id,
    businessAskedAt: r.business_asked_at,
    customerName: r.customer_name,
    mode: r.mode,
    modeReason: r.mode_reason,
    entrySource: r.entry_source,
    referral: r.referral,
    freeWindowExpiresAt: r.free_window_expires_at,
    serviceWindowExpiresAt: r.service_window_expires_at,
    lastCustomerMsgAt: r.last_customer_msg_at,
    lastOwnerMsgAt: r.last_owner_msg_at,
    summary: r.summary,
    summaryUntilId: Number(r.summary_until_id ?? 0),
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

/**
 * Routes (from = null) or moves the chat to a business, only if it still belongs to `from`. False if not.
 * The customer's unanswered messages and everything stored before routing move with it; messages
 * already answered keep their business. Moving drops the other business's unfinished order, quotes and summary.
 */
export async function setBusiness(id: number, from: BusinessId | null, to: BusinessId, db: Db): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE conversations
        SET business_id = $3,
            order_draft = CASE WHEN $2::text IS NULL THEN order_draft END,
            order_draft_updated_at = CASE WHEN $2::text IS NULL THEN order_draft_updated_at END,
            draft_notified_at = CASE WHEN $2::text IS NULL THEN draft_notified_at END,
            quotes = NULL, quotes_updated_at = NULL, summary = NULL, summary_until_id = NULL,
            updated_at = now()
      WHERE id = $1 AND business_id IS NOT DISTINCT FROM $2::text`,
    [id, from, to],
  );
  if (rowCount !== 1) return false;
  await db.query(
    `UPDATE messages SET business_id = $2
      WHERE conversation_id = $1
        AND (business_id IS NULL
             OR (sender = 'customer'
                 AND id > COALESCE((SELECT max(id) FROM messages WHERE conversation_id = $1 AND sender <> 'customer'), 0)))`,
    [id, to],
  );
  return true;
}

/** The "wooden items or printing?" question was sent in this chat. */
export async function markBusinessAsked(id: number, db: Db = pool): Promise<void> {
  await db.query('UPDATE conversations SET business_asked_at = now(), updated_at = now() WHERE id = $1', [id]);
}

/** A TikTok link has no ad data: its pre-filled text names TikTok. Only for a chat without a known source. */
export async function setTikTokSource(id: number, db: Db = pool): Promise<void> {
  await db.query(`UPDATE conversations SET entry_source = 'tiktok', updated_at = now() WHERE id = $1 AND entry_source = 'organic'`, [id]);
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

/**
 * Meta reported the real end of this chat's free entry point (ad) window: it replaces our
 * estimate. Returns true if the stored value changed.
 */
export async function setFreeWindowExpiry(id: number, expiresAt: Date, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE conversations SET free_window_expires_at = $2, updated_at = now()
      WHERE id = $1 AND free_window_expires_at IS DISTINCT FROM $2::timestamptz`,
    [id, expiresAt],
  );
  return rowCount === 1;
}

/**
 * Sets the mode and returns the previous mode (null if the conversation does not exist).
 * If the chat is already in that mode, the original reason and change time are kept, so an
 * owner replying in a refund chat does not turn "rule:refund" into a plain owner takeover.
 */
export async function setMode(id: number, mode: Mode, reason: string, db: Db = pool): Promise<Mode | null> {
  const { rows } = await db.query<{ old_mode: Mode }>(
    `WITH old AS (SELECT id, mode AS old_mode FROM conversations WHERE id = $1 FOR UPDATE)
     UPDATE conversations c
        SET mode = $2,
            mode_reason = CASE WHEN old.old_mode = $2 THEN c.mode_reason ELSE $3 END,
            mode_changed_at = CASE WHEN old.old_mode = $2 THEN c.mode_changed_at ELSE now() END,
            updated_at = now()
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
export interface AutoReturnPolicy {
  quietMinutes: number;
  /** Also return chats the AI handed off where the owner never replied. */
  includeUnansweredHandoffs: boolean;
}

/**
 * Handoffs caused by a technical failure (Gemini down, send failed, ...): nothing about the
 * customer needs a person, so they return to the AI like an owner takeover does.
 */
export const TECHNICAL_HANDOFF_REASONS = ['ai_invalid_output', 'ai_llm_error', 'ai_send_failed', 'ai_job_failed'];

/**
 * Who may return to the AI once the owner has been quiet `quietMinutes`
 * (quiet = since max(mode change, owner's last message)):
 *  - owner takeovers (owner_echo) and technical handoffs: always
 *  - rule:* and ai_handoff (refund, complaint, asked for a person, ...): only with the flag
 *  - owner_command ("take <number>"): never; only "ai <number>" gives it back
 *  - not_customer (Phase 5B: personal / supplier / courier): never
 */
const AUTO_RETURN_WHERE = `
  mode = 'human' AND mode_changed_at IS NOT NULL
  AND mode_reason IS DISTINCT FROM 'owner_command'
  AND mode_reason IS DISTINCT FROM 'not_customer'
  AND GREATEST(mode_changed_at, COALESCE(last_owner_msg_at, mode_changed_at))
      < $1::timestamptz - make_interval(mins => $2)
  AND (mode_reason = 'owner_echo' OR mode_reason = ANY($3::text[]) OR $4::boolean)`;

const autoReturnParams = (now: Date, p: AutoReturnPolicy) => [
  now,
  p.quietMinutes,
  TECHNICAL_HANDOFF_REASONS,
  p.includeUnansweredHandoffs,
];

/** Chats currently eligible for auto-return (candidates; each is re-checked when switched). */
export async function findAutoReturnDue(now: Date, p: AutoReturnPolicy, limit = 100, db: Db = pool): Promise<number[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM conversations WHERE ${AUTO_RETURN_WHERE} ORDER BY mode_changed_at LIMIT $5`,
    [...autoReturnParams(now, p), limit],
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Switches one chat back to the AI if it is STILL eligible (re-checked in the same UPDATE, so an
 * owner message that just arrived keeps it human). Returns the previous reason, or null if not switched.
 */
export async function returnToAiIfQuiet(id: number, now: Date, p: AutoReturnPolicy, db: Db = pool): Promise<string | null> {
  const { rows } = await db.query<{ previous_reason: string | null }>(
    `WITH old AS (SELECT id, mode_reason FROM conversations WHERE id = $5 AND ${AUTO_RETURN_WHERE} FOR UPDATE)
     UPDATE conversations c
        SET mode = 'ai', mode_reason = 'auto_return', mode_changed_at = $1, updated_at = now()
       FROM old
      WHERE c.id = old.id
      RETURNING old.mode_reason AS previous_reason`,
    [...autoReturnParams(now, p), id],
  );
  return rows.length ? (rows[0]?.previous_reason ?? 'unknown') : null;
}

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
            draft_notified_at = CASE WHEN $2::jsonb IS NULL THEN NULL ELSE draft_notified_at END,
            updated_at = now()
      WHERE id = $1`,
    [id, draft === null ? null : JSON.stringify(draft)],
  );
}

/**
 * Takes one chat of the AI whose customer stopped in the middle of an order and marks it as told,
 * so each unfinished order gives one notice. A product or a quantity alone is a price question, not an order.
 */
export async function claimAbandonedDraft(
  now: Date,
  quietMinutes: number,
  maxAgeHours: number,
  db: Db = pool,
): Promise<{ convo: Conversation; draft: Record<string, unknown> } | null> {
  const { rows } = await db.query<Row & { order_draft: Record<string, unknown> }>(
    `UPDATE conversations SET draft_notified_at = $1::timestamptz
      WHERE id = (
        SELECT id FROM conversations
         WHERE mode = 'ai' AND business_id IS NOT NULL
           AND order_draft ?| ARRAY['name', 'city', 'address']
           -- The bot asked last: the customer is the one who stopped (not waiting for us).
           AND (SELECT m.sender FROM messages m
                 WHERE m.conversation_id = conversations.id AND m.origin = 'live' AND NOT m.over_limit
                 ORDER BY m.sent_at DESC, m.id DESC LIMIT 1) = 'ai'
           -- The owner has not written in this chat since the order details were saved.
           AND (last_owner_msg_at IS NULL OR last_owner_msg_at < order_draft_updated_at)
           AND order_draft_updated_at > $1::timestamptz - make_interval(hours => $3)
           AND GREATEST(order_draft_updated_at, last_customer_msg_at) <= $1::timestamptz - make_interval(mins => $2)
           AND (draft_notified_at IS NULL OR draft_notified_at <= $1::timestamptz - make_interval(hours => $3))
         ORDER BY id LIMIT 1
           FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [now, quietMinutes, maxAgeHours],
  );
  return rows[0] ? { convo: toConversation(rows[0]), draft: rows[0].order_draft } : null;
}

/** The notice could not be sent: it is tried again. */
export async function releaseAbandonedDraft(id: number, db: Db = pool): Promise<void> {
  await db.query('UPDATE conversations SET draft_notified_at = NULL WHERE id = $1', [id]);
}

/** Inputs of the chat's latest price quotes; none if untouched for `maxAgeHours`. */
export async function getQuotes(id: number, businessId: BusinessId, maxAgeHours: number, db: Db = pool): Promise<unknown[]> {
  const { rows } = await db.query<{ quotes: unknown }>(
    `SELECT quotes FROM conversations
      WHERE id = $1 AND business_id = $3 AND quotes_updated_at > now() - make_interval(hours => $2)`,
    [id, maxAgeHours, businessId],
  );
  const quotes = rows[0]?.quotes;
  return Array.isArray(quotes) ? quotes : [];
}

/** Saves (or clears, with null) the inputs of the chat's latest price quotes, if it still belongs to the business. */
export async function setQuotes(
  id: number,
  businessId: BusinessId,
  quotes: readonly unknown[] | null,
  db: Db = pool,
): Promise<void> {
  await db.query(
    `UPDATE conversations
        SET quotes = $2, quotes_updated_at = CASE WHEN $2::jsonb IS NULL THEN NULL ELSE now() END, updated_at = now()
      WHERE id = $1 AND business_id = $3`,
    [id, quotes === null ? null : JSON.stringify(quotes), businessId],
  );
}

/** Replaces the summary, only if the chat still has the business and summary it was made from. False if not. */
export async function setSummary(convo: Conversation, summary: string, untilId: number, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE conversations SET summary = $2, summary_until_id = $3, updated_at = now()
      WHERE id = $1 AND business_id = $4 AND COALESCE(summary_until_id, 0) = $5`,
    [convo.id, summary, untilId, convo.businessId, convo.summaryUntilId],
  );
  return rowCount === 1;
}

export async function touchOwnerMessage(id: number, at: Date, db: Db = pool): Promise<void> {
  await db.query(
    `UPDATE conversations
        SET last_owner_msg_at = GREATEST(last_owner_msg_at, $2::timestamptz), updated_at = now()
      WHERE id = $1`,
    [id, at],
  );
}

/** mode_reason for switches made by an owner admin command ("ai <number>" / "take <number>"). */
export const OWNER_COMMAND_REASON = 'owner_command';

/**
 * Owner command: sets the mode AND the reason (unlike setMode, which keeps an existing reason),
 * so "take" pins a chat to the owner even if it was already human. Returns the previous
 * mode and reason, or null if the conversation does not exist.
 */
export async function forceMode(
  id: number,
  mode: Mode,
  reason: string,
  db: Db = pool,
): Promise<{ mode: Mode; reason: string | null } | null> {
  const { rows } = await db.query<{ old_mode: Mode; old_reason: string | null }>(
    `WITH old AS (SELECT id, mode AS old_mode, mode_reason AS old_reason FROM conversations WHERE id = $1 FOR UPDATE)
     UPDATE conversations c
        SET mode = $2, mode_reason = $3, mode_changed_at = now(), updated_at = now()
       FROM old
      WHERE c.id = old.id
     RETURNING old.old_mode, old.old_reason`,
    [id, mode, reason],
  );
  const r = rows[0];
  return r ? { mode: r.old_mode, reason: r.old_reason } : null;
}

export interface OwnerChat {
  waId: string;
  customerName: string | null;
  modeReason: string | null;
  modeChangedAt: Date | null;
}

/** Chats the owner is handling (mode human), oldest switch first, plus the total count. */
export async function listOwnerChats(limit: number, db: Db = pool): Promise<{ total: number; chats: OwnerChat[] }> {
  const { rows } = await db.query<{
    wa_id: string;
    customer_name: string | null;
    mode_reason: string | null;
    mode_changed_at: Date | null;
    total: string;
  }>(
    `SELECT wa_id, customer_name, mode_reason, mode_changed_at, count(*) OVER () AS total
       FROM conversations WHERE mode = 'human'
      ORDER BY mode_changed_at ASC NULLS FIRST, id ASC
      LIMIT $1`,
    [limit],
  );
  return {
    total: rows[0] ? Number(rows[0].total) : 0,
    chats: rows.map((r) => ({
      waId: r.wa_id,
      customerName: r.customer_name,
      modeReason: r.mode_reason,
      modeChangedAt: r.mode_changed_at,
    })),
  };
}
