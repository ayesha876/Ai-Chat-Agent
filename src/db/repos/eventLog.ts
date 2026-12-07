/** Audit trail: rule triggers, mode changes, admin commands, AI decisions, errors. */
import { logger } from '../../logger.js';
import { type Db, pool } from '../pool.js';

export type EventKind =
  | 'mode_change'
  | 'business_routed'
  | 'business_switched'
  | 'business_set_by_owner'
  | 'business_classified'
  | 'business_classifier_failed'
  | 'business_mention'
  | 'duplicate_ignored'
  | 'admin_message'
  | 'owner_echo_ignored'
  | 'no_reply_type'
  | 'history_sync'
  | 'history_declined'
  | 'app_state_sync'
  | 'contact_sync'
  | 'group_message_ignored'
  | 'reply_skipped'
  | 'audience_classified'
  | 'audience_classifier_failed'
  | 'not_customer'
  | 'number_ignored'
  | 'number_unignored'
  | 'account_update'
  | 'unknown_webhook'
  | 'status_unmatched'
  | 'reply_sent'
  | 'reply_dropped'
  | 'reply_failed'
  | 'parse_problem'
  | 'read_typing_failed'
  | 'llm_retry'
  | 'llm_failed'
  | 'ai_handoff'
  | 'order_complete'
  | 'order_draft_updated'
  | 'order_incomplete'
  | 'no_reply_needed'
  | 'reply_superseded'
  | 'reply_job_failed'
  | 'rule_triggered'
  | 'reply_cancelled'
  | 'reply_overlapped_owner'
  | 'handoff_alert_failed'
  | 'reply_held'
  | 'admin_command'
  | 'admin_command_duplicate'
  | 'admin_reply_failed'
  | 'ai_paused'
  | 'ai_resumed'
  | 'order_written'
  | 'order_sheet_retry'
  | 'order_sheet_failed'
  | 'reply_window_closed'
  | 'reply_delivery_failed'
  | 'owner_alert_failed'
  | 'free_window_updated'
  | 'cost_alert';

/** Audit log that never throws: for paths where a DB blip must not abort a reply or an owner alert. */
export async function logEventSafe(kind: EventKind, conversationId: number | null, data: object = {}): Promise<void> {
  await logEvent(kind, conversationId, data).catch((err: unknown) =>
    logger.error({ err, kind, conversationId }, 'could not write event_log'),
  );
}

/** Event data holding an order: the customer's name, phone and address. */
const ORDER_KEYS: ReadonlySet<string> = new Set(['order', 'droppedDraft']);

/** The data for the server log: orders are reduced to the names of their fields. */
function withoutOrderDetails(data: object): object {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, ORDER_KEYS.has(key) && value ? Object.keys(value) : value]),
  );
}

/** Writes the full event to event_log; the server log gets it without customer details. */
export async function logEvent(
  kind: EventKind,
  conversationId: number | null,
  data: object = {},
  db: Db = pool,
): Promise<void> {
  logger.info({ kind, conversationId, ...withoutOrderDetails(data) }, kind);
  await db.query(
    `INSERT INTO event_log (conversation_id, kind, data, business_id)
     VALUES ($1, $2, $3, (SELECT business_id FROM conversations WHERE id = $1))`,
    [conversationId, kind, JSON.stringify(data)],
  );
}

/** True if this chat already has an event of this kind in the last `hours`. */
export async function hasRecentEvent(kind: EventKind, conversationId: number, hours: number, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM event_log
      WHERE conversation_id = $1 AND kind = $2 AND created_at > now() - make_interval(hours => $3) LIMIT 1`,
    [conversationId, kind, hours],
  );
  return (rowCount ?? 0) > 0;
}
