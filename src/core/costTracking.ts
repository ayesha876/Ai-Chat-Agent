/**
 * Message costs (Phase 7), DB side: records Meta's pricing for every priced status, alerts the
 * owner once per month at each free tier threshold (rules.yaml cost.alert_at), and builds the
 * cost report for the `cost` command and scripts/cost-report.ts.
 */
import type { Adapters } from '../adapters/index.js';
import { rules } from '../config/rules.js';
import { type Db, pool } from '../db/pool.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import * as messageCosts from '../db/repos/messageCosts.js';
import { logger } from '../logger.js';
import type { Pricing } from '../webhook/types.js';
import { countCosts, formatCostReport, thresholdsCrossed } from './costs.js';

/** "2026-11" in the business time zone (one set of free tier alerts per month). */
export function monthKey(now: Date, timeZone: string = rules.admin.timezone): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit' }).format(now);
}

function tierAlertText(used: number, threshold: number, limit: number, period: string): string {
  if (threshold >= limit) {
    return `WhatsApp free tier khatam (${period}): ${used}/${limit} service messages. Ab har reply ka charge lagega. Details: cost`;
  }
  return `WhatsApp free tier: ${used}/${limit} service messages is mahine (${period}) use ho gaye. ${limit} ke baad har reply ka charge lagega.`;
}

/** Alerts the owner once per month per threshold reached. A failed alert is retried on the next service status. */
export async function checkFreeTier(adapters: Adapters, now: Date = new Date()): Promise<void> {
  const { free_service_messages_per_month: limit, alert_at: thresholds } = rules.cost;
  const used = await messageCosts.serviceCountThisMonth(now, rules.admin.timezone);
  const period = monthKey(now);
  for (const threshold of thresholdsCrossed(used, thresholds)) {
    if (!(await messageCosts.claimAlert(period, threshold))) continue; // already sent this month
    try {
      await adapters.alerts.sendText(tierAlertText(used, threshold, limit, period));
      await logEventSafe('cost_alert', null, { period, threshold, used, limit });
    } catch (err) {
      logger.error({ err, period, threshold }, 'free tier alert failed (retried on the next service message)');
      await messageCosts.releaseAlert(period, threshold);
    }
  }
}

/** Stores one message's pricing; service messages then count toward the free tier alerts. */
export async function recordPricing(
  adapters: Adapters,
  m: { wamid: string; conversationId: number | null; recipient: string; pricing: Pricing; pricedAt: Date },
): Promise<void> {
  await messageCosts.record(m);
  if (m.pricing.category === 'service') await checkFreeTier(adapters);
}

/** The `cost` command reply: today and this month (admin.timezone). */
export async function buildCostReport(now: Date = new Date(), db: Db = pool): Promise<string> {
  const tz = rules.admin.timezone;
  const [today, month] = await Promise.all([
    messageCosts.groupedSince('day', now, tz, db),
    messageCosts.groupedSince('month', now, tz, db),
  ]);
  return formatCostReport(
    { today: countCosts(today), month: countCosts(month) },
    { freeTierLimit: rules.cost.free_service_messages_per_month, currency: rules.cost.currency, rates: rules.cost.rates },
  );
}
