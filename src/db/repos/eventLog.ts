/** Audit trail: rule triggers, mode changes, admin commands, AI decisions, errors. */
import { logger } from '../../logger.js';
import { type Db, pool } from '../pool.js';

export type EventKind =
  | 'mode_change'
  | 'duplicate_ignored'
  | 'admin_message'
  | 'owner_echo_ignored'
  | 'no_reply_type'
  | 'history_sync'
  | 'history_declined'
  | 'app_state_sync'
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
  | 'reply_job_failed';

export async function logEvent(
  kind: EventKind,
  conversationId: number | null,
  data: object = {},
  db: Db = pool,
): Promise<void> {
  logger.info({ kind, conversationId, ...data }, kind);
  await db.query('INSERT INTO event_log (conversation_id, kind, data) VALUES ($1, $2, $3)', [
    conversationId,
    kind,
    JSON.stringify(data),
  ]);
}
