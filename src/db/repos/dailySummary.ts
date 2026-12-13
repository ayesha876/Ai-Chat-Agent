/** Figures of one day per business, for the owner's daily summary. */
import type { BusinessId } from '../../business/ids.js';
import { type Db, pool } from '../pool.js';

export interface DayFigures {
  /** null = chats that were not routed to a business. */
  businessId: BusinessId | null;
  chats: number;
  orders: number;
  pieces: number;
  /** Chats that went to the owner, by reason ("rule:discount", "ai_handoff"), most first. */
  handoffs: { reason: string; count: number }[];
  /** Replies sent to customers. */
  replies: number;
  /** All AI calls (replies, classifiers, summaries, answers that were not sent). */
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

interface OfBusiness {
  business_id: BusinessId | null;
}

/** `from` is included, `to` is not. */
export async function dayFigures(from: Date, to: Date, db: Db = pool): Promise<DayFigures[]> {
  const range = [from, to];
  const chats = await db.query<OfBusiness & { n: number }>(
    // Only chats the bot looks at: not ignored numbers, saved contacts or messages over the rate limit.
    `SELECT m.business_id, count(DISTINCT m.conversation_id)::int AS n FROM messages m
      WHERE m.sender = 'customer' AND m.origin = 'live' AND NOT m.over_limit
        AND m.sent_at >= $1 AND m.sent_at < $2
        AND NOT EXISTS (SELECT 1 FROM event_log e
                         WHERE e.kind = 'reply_skipped' AND e.conversation_id = m.conversation_id
                           AND e.data->>'wamid' = m.wamid)
      GROUP BY m.business_id`,
    range,
  );
  const orders = await db.query<OfBusiness & { n: number; pieces: number }>(
    `SELECT business_id, count(*)::int AS n, COALESCE(sum(quantity), 0)::int AS pieces FROM orders
      WHERE created_at >= $1 AND created_at < $2
      GROUP BY business_id`,
    range,
  );
  const handoffs = await db.query<OfBusiness & { reason: string; n: number }>(
    `SELECT business_id, data->>'reason' AS reason, count(*)::int AS n FROM event_log
      WHERE kind = 'mode_change' AND data->>'from' = 'ai' AND data->>'to' = 'human'
        AND (starts_with(data->>'reason', 'rule:') OR starts_with(data->>'reason', 'ai_'))
        AND created_at >= $1 AND created_at < $2
      GROUP BY business_id, data->>'reason'
      ORDER BY n DESC, reason`,
    range,
  );
  const replies = await db.query<OfBusiness & { n: number }>(
    `SELECT business_id, count(*)::int AS n FROM event_log
      WHERE kind = 'reply_sent' AND created_at >= $1 AND created_at < $2
      GROUP BY business_id`,
    range,
  );
  // Every AI call, also replies that were not sent, classifiers and summaries (same as the daily limit).
  const ai = await db.query<OfBusiness & { calls: string; input: string; output: string; cached: string; cost: string }>(
    `SELECT business_id, sum(calls) AS calls, sum(input_tokens) AS input, sum(output_tokens) AS output,
            sum(cached_tokens) AS cached, sum(cost_usd) AS cost
       FROM llm_usage
      WHERE created_at >= $1 AND created_at < $2
      GROUP BY business_id`,
    range,
  );

  const all: readonly OfBusiness[] = [...chats.rows, ...orders.rows, ...handoffs.rows, ...replies.rows, ...ai.rows];
  return [...new Set(all.map((r) => r.business_id))].map((businessId) => {
    const isOwn = (r: OfBusiness) => r.business_id === businessId;
    const order = orders.rows.find(isOwn);
    const usage = ai.rows.find(isOwn);
    return {
      businessId,
      chats: chats.rows.find(isOwn)?.n ?? 0,
      orders: order?.n ?? 0,
      pieces: order?.pieces ?? 0,
      handoffs: handoffs.rows.filter(isOwn).map((h) => ({ reason: h.reason, count: h.n })),
      replies: replies.rows.find(isOwn)?.n ?? 0,
      calls: Number(usage?.calls ?? 0),
      inputTokens: Number(usage?.input ?? 0),
      outputTokens: Number(usage?.output ?? 0),
      cachedTokens: Number(usage?.cached ?? 0),
      costUsd: Number(usage?.cost ?? 0),
    };
  });
}

/** Start of yesterday and start of today in `timeZone`. */
export async function yesterday(now: Date, timeZone: string, db: Db = pool): Promise<{ from: Date; to: Date }> {
  const { rows } = await db.query<{ from: Date; to: Date }>(
    `SELECT (date_trunc('day', $1::timestamptz AT TIME ZONE $2) - interval '1 day') AT TIME ZONE $2 AS "from",
            date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2 AS "to"`,
    [now, timeZone],
  );
  return rows[0] as { from: Date; to: Date };
}
