/** AI calls and tokens per chat, for the daily limits (core/aiLimits.ts). */
import { type Db, pool } from '../pool.js';

/** Start of the day of $1 in time zone $2. */
const DAY_START = `date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2`;

export interface UsageRow {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export async function record(conversationId: number, u: UsageRow, db: Db = pool): Promise<void> {
  await db.query(
    `INSERT INTO llm_usage (conversation_id, calls, tokens, input_tokens, output_tokens, cached_tokens, cost_usd, business_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT business_id FROM conversations WHERE id = $1))`,
    [conversationId, u.calls, u.inputTokens + u.outputTokens, u.inputTokens, u.outputTokens, u.cachedTokens, u.costUsd],
  );
}

export async function callsToday(conversationId: number, now: Date, timeZone: string, db: Db = pool): Promise<number> {
  const { rows } = await db.query<{ calls: string }>(
    `SELECT COALESCE(sum(calls), 0) AS calls FROM llm_usage WHERE created_at >= ${DAY_START} AND conversation_id = $3`,
    [now, timeZone, conversationId],
  );
  return Number(rows[0]?.calls ?? 0);
}

/** All chats of all businesses together. */
export async function tokensToday(now: Date, timeZone: string, db: Db = pool): Promise<number> {
  const { rows } = await db.query<{ tokens: string }>(
    `SELECT COALESCE(sum(tokens), 0) AS tokens FROM llm_usage WHERE created_at >= ${DAY_START}`,
    [now, timeZone],
  );
  return Number(rows[0]?.tokens ?? 0);
}
