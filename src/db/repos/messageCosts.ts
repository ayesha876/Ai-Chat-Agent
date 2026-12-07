/** Data access for message_costs (Meta per-message pricing) and cost_alerts (Phase 7). */
import type { CostRow } from '../../core/costs.js';
import type { Pricing } from '../../webhook/types.js';
import { type Db, pool } from '../pool.js';

export interface PricedMessage {
  wamid: string;
  conversationId: number | null;
  recipient: string;
  pricing: Pricing;
  pricedAt: Date;
}

/**
 * Stores (or refreshes) one message's pricing. The earliest status time is kept (statuses can
 * arrive out of order), so "delivered" never moves a message into another day. Unknown category/type -> 'unknown'.
 */
export async function record(m: PricedMessage, db: Db = pool): Promise<void> {
  await db.query(
    `INSERT INTO message_costs
       (wamid, conversation_id, recipient, billable, pricing_model, category, type, subtype, priced_at, business_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT business_id FROM conversations WHERE id = $2))
     ON CONFLICT (wamid) DO UPDATE SET
       conversation_id = COALESCE(message_costs.conversation_id, EXCLUDED.conversation_id),
       business_id = COALESCE(message_costs.business_id, EXCLUDED.business_id),
       billable = EXCLUDED.billable,
       pricing_model = EXCLUDED.pricing_model,
       category = EXCLUDED.category,
       type = EXCLUDED.type,
       subtype = EXCLUDED.subtype,
       priced_at = LEAST(message_costs.priced_at, EXCLUDED.priced_at)`,
    [
      m.wamid,
      m.conversationId,
      m.recipient,
      m.pricing.billable ?? true, // Meta always sends it; if missing, count it as billed (never under-report)
      m.pricing.pricing_model ?? null,
      m.pricing.category ?? 'unknown',
      m.pricing.type ?? 'unknown',
      m.pricing.subtype ?? null,
      m.pricedAt,
    ],
  );
}

/** Start of the current day/month in `timeZone`, as SQL (params: $1 now, $2 time zone). */
const periodStart = (unit: 'day' | 'month') =>
  `(date_trunc('${unit}', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2)`;

/** Priced messages grouped by billable/category/type since the start of today or this month. */
export async function groupedSince(
  unit: 'day' | 'month',
  now: Date,
  timeZone: string,
  db: Db = pool,
): Promise<CostRow[]> {
  const { rows } = await db.query<{ billable: boolean; category: string; type: string; count: number }>(
    `SELECT billable, category, type, count(*)::int AS count
       FROM message_costs
      WHERE priced_at >= ${periodStart(unit)} AND priced_at <= $1::timestamptz
      GROUP BY billable, category, type`,
    [now, timeZone],
  );
  return rows;
}

/** Service messages (what Meta's monthly free tier counts) since the start of this month. */
export async function serviceCountThisMonth(now: Date, timeZone: string, db: Db = pool): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM message_costs
      WHERE category = 'service' AND priced_at >= ${periodStart('month')} AND priced_at <= $1::timestamptz`,
    [now, timeZone],
  );
  return rows[0]?.n ?? 0;
}

/** Claims the alert for (period, threshold). True only for the first caller (alert not sent yet). */
export async function claimAlert(period: string, threshold: number, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    'INSERT INTO cost_alerts (period, threshold) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [period, threshold],
  );
  return rowCount === 1;
}

/** Gives a claimed alert back (the alert could not be sent), so the next status retries it. */
export async function releaseAlert(period: string, threshold: number, db: Db = pool): Promise<void> {
  await db.query('DELETE FROM cost_alerts WHERE period = $1 AND threshold = $2', [period, threshold]);
}
