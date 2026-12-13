/** The owner's daily summary: yesterday's chats, orders, handoffs, AI use and WhatsApp cost. */
import type { Adapters } from '../adapters/index.js';
import { businesses } from '../business/registry.js';
import { rules } from '../config/rules.js';
import { type DayFigures, dayFigures, yesterday } from '../db/repos/dailySummary.js';
import * as messageCosts from '../db/repos/messageCosts.js';
import { logger } from '../logger.js';
import { type CostCounts, countCosts, estimateCost } from './costs.js';

const MIN_CACHE_PERCENT = 60;
/** Keeps the message short enough for a WhatsApp template. */
const MAX_REASONS = 5;
/** Key in cost_alerts: one summary per day, also after a restart. */
const SUMMARY_STEP = 1;

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

function aiLine(f: DayFigures): string[] {
  if (f.inputTokens === 0) return [];
  const tokens = f.inputTokens + f.outputTokens;
  const perCall = Math.round(tokens / Math.max(1, f.calls));
  const cache = percent(f.cachedTokens, f.inputTokens);
  const low = cache < MIN_CACHE_PERCENT ? ` (kam hai, ${MIN_CACHE_PERCENT}% hona chahiye)` : '';
  return [
    `AI: ${f.replies} replies, ${f.calls} calls, ${tokens} tokens (${perCall} per call), cache ${cache}%${low}, $${f.costUsd.toFixed(3)}`,
  ];
}

function handoffLine(f: DayFigures): string[] {
  const total = f.handoffs.reduce((sum, h) => sum + h.count, 0);
  if (total === 0) return [];
  const reasons = f.handoffs.slice(0, MAX_REASONS).map((h) => `${h.reason.replace(/^rule:/, '')} ${h.count}`);
  return [`Aap ke paas: ${total} (${percent(total, f.chats)}%): ${reasons.join(', ')}`];
}

function businessLines(f: DayFigures): string[] {
  const name = f.businessId ? businesses[f.businessId].brandName : 'Business clear nahi';
  return [`${name}: ${f.chats} chats, ${f.orders} orders, ${f.pieces} pieces`, ...handoffLine(f), ...aiLine(f)];
}

export function formatDailySummary(day: string, figures: readonly DayFigures[], whatsapp: CostCounts): string {
  const { amount } = estimateCost(whatsapp.billableByCategory, rules.cost.rates);
  const cost = amount === null ? 'rate not set' : `${rules.cost.currency} ${amount}`;
  return [
    `Daily summary ${day}`,
    ...figures.flatMap(businessLines),
    `WhatsApp: ${whatsapp.total} messages, ${whatsapp.billable} billable, ${cost}`,
  ].join('\n');
}

/** Sends yesterday's summary once, from admin.daily_summary_hour on. True if it went out. */
export async function sendDailySummary(adapters: Adapters, now: Date = new Date()): Promise<boolean> {
  const { timezone, daily_summary_hour: hour } = rules.admin;
  if (hour === null) return false;
  const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
  if (localHour < hour) return false;

  const { from, to } = await yesterday(now, timezone);
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(from);
  const key = `summary ${day}`;
  if (!(await messageCosts.claimAlert(key, SUMMARY_STEP))) return false;
  try {
    const figures = await dayFigures(from, to);
    if (figures.length === 0) return false; // A quiet day: no (possibly paid) message.
    const costs = await messageCosts.groupedSince('day', new Date(to.getTime() - 1), timezone);
    await adapters.alerts.sendText(formatDailySummary(day, figures, countCosts(costs)));
    return true;
  } catch (err) {
    logger.error({ err }, 'daily summary failed, it is tried again later');
    await messageCosts.releaseAlert(key, SUMMARY_STEP);
    return false;
  }
}
