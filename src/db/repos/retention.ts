/**
 * Deletes what customers, the AI and the owner wrote once it is older than `days`. Rows stay (dedupe,
 * statistics), only their text goes. The orders table is never touched.
 */
import { withTransaction } from '../pool.js';

export interface DeletedText {
  messages: number;
  conversations: number;
  webhookEvents: number;
  events: number;
  adminReplies: number;
}

export async function deleteOldText(days: number): Promise<DeletedText> {
  return withTransaction(async (tx) => {
    const run = async (sql: string) => (await tx.query(sql, [days])).rowCount ?? 0;
    const cutoff = 'now() - make_interval(days => $1)';
    return {
      messages: await run(
        `UPDATE messages SET body = NULL, media = NULL, raw = NULL
          WHERE sent_at < ${cutoff} AND (body IS NOT NULL OR media IS NOT NULL OR raw IS NOT NULL)`,
      ),
      conversations: await run(
        `WITH old AS (
           SELECT c.id,
                  COALESCE(c.quotes IS NOT NULL AND c.quotes_updated_at < ${cutoff}, false) AS quotes,
                  COALESCE(c.order_draft IS NOT NULL AND c.order_draft_updated_at < ${cutoff}, false) AS draft,
                  -- The newest message in the summary is old.
                  c.summary IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = c.summary_until_id AND m.sent_at >= ${cutoff}) AS summary
             FROM conversations c
         )
         UPDATE conversations c
            SET quotes = CASE WHEN NOT old.quotes THEN c.quotes END,
                order_draft = CASE WHEN NOT old.draft THEN c.order_draft END,
                summary = CASE WHEN NOT old.summary THEN c.summary END
           FROM old
          WHERE c.id = old.id AND (old.quotes OR old.draft OR old.summary)`,
      ),
      webhookEvents: await run(
        `UPDATE webhook_events SET raw = NULL, error = NULL
          WHERE received_at < ${cutoff} AND (raw IS NOT NULL OR error IS NOT NULL)`,
      ),
      // Tokens and costs are kept.
      events: await run(
        `UPDATE event_log
            SET data = jsonb_strip_nulls(jsonb_build_object('usage', data->'usage', 'costUsd', data->'costUsd'))
          WHERE created_at < ${cutoff} AND data - 'usage' - 'costUsd' <> '{}'::jsonb`,
      ),
      // The reply to "status" quotes the customer's last messages.
      adminReplies: await run(`UPDATE admin_commands SET reply = NULL WHERE created_at < ${cutoff} AND reply IS NOT NULL`),
    };
  });
}
