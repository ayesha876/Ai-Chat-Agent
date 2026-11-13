/**
 * Message costs (Phase 7), pure part: counting Meta's per-message pricing, estimating cost from
 * the owner's rates (rules.yaml `cost.rates`, never guessed) and formatting the owner report.
 * The DB/alert side lives in core/costTracking.ts.
 */

/** One group of priced messages (from message_costs). */
export interface CostRow {
  billable: boolean;
  category: string;
  type: string;
  count: number;
}

export interface CostCounts {
  total: number;
  free: number;
  billable: number;
  /** Free messages by Meta pricing type (free_customer_service, free_entry_point, ...). */
  freeByType: Record<string, number>;
  /** Billable messages by Meta category (service, marketing, utility, ...). */
  billableByCategory: Record<string, number>;
  /** Category "service" (free or billed): what the monthly free tier counts. */
  serviceMessages: number;
}

const add = (map: Record<string, number>, key: string, n: number): Record<string, number> => ({
  ...map,
  [key]: (map[key] ?? 0) + n,
});

export function countCosts(rows: readonly CostRow[]): CostCounts {
  return rows.reduce<CostCounts>(
    (c, r) => ({
      total: c.total + r.count,
      free: c.free + (r.billable ? 0 : r.count),
      billable: c.billable + (r.billable ? r.count : 0),
      freeByType: r.billable ? c.freeByType : add(c.freeByType, r.type, r.count),
      billableByCategory: r.billable ? add(c.billableByCategory, r.category, r.count) : c.billableByCategory,
      serviceMessages: c.serviceMessages + (r.category === 'service' ? r.count : 0),
    }),
    { total: 0, free: 0, billable: 0, freeByType: {}, billableByCategory: {}, serviceMessages: 0 },
  );
}

/** Rate per billable message, by category. null / missing = the owner has not set it yet. */
export type Rates = Readonly<Record<string, number | null>>;

export function estimateCost(
  billableByCategory: Readonly<Record<string, number>>,
  rates: Rates,
): { amount: number | null; missingRates: string[] } {
  let amount = 0;
  const missingRates: string[] = [];
  for (const [category, n] of Object.entries(billableByCategory)) {
    if (n === 0) continue;
    const rate = rates[category];
    if (rate === null || rate === undefined) missingRates.push(category);
    else amount += n * rate;
  }
  return missingRates.length ? { amount: null, missingRates } : { amount: Math.round(amount * 100) / 100, missingRates };
}

/** Free tier alert thresholds reached by `used`, lowest first. */
export function thresholdsCrossed(used: number, thresholds: readonly number[]): number[] {
  return [...thresholds].filter((t) => used >= t).sort((a, b) => a - b);
}

export interface CostReport {
  today: CostCounts;
  month: CostCounts;
}

export interface ReportOptions {
  freeTierLimit: number;
  currency: string;
  rates: Rates;
}

const byCategory = (m: Readonly<Record<string, number>>) =>
  Object.entries(m)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');

function estimateText(r: CostReport, o: ReportOptions): string {
  const today = estimateCost(r.today.billableByCategory, o.rates);
  const month = estimateCost(r.month.billableByCategory, o.rates);
  const missing = [...new Set([...today.missingRates, ...month.missingRates])];
  if (missing.length) return `rate not set (${missing.join(', ')})`;
  return `${o.currency} ${today.amount} | ${o.currency} ${month.amount}`;
}

/** The `cost` command reply (also printed by scripts/cost-report.ts). */
export function formatCostReport(r: CostReport, o: ReportOptions): string {
  const split = byCategory(r.month.billableByCategory);
  return [
    'Cost (aaj | is mahine):',
    `Messages: ${r.today.total} | ${r.month.total}`,
    `Free: ${r.today.free} | ${r.month.free}`,
    `Billable: ${r.today.billable} | ${r.month.billable}${split ? ` (${split})` : ''}`,
    `Free tier: ${r.month.serviceMessages}/${o.freeTierLimit} service messages is mahine`,
    `Estimated: ${estimateText(r, o)}`,
  ].join('\n');
}
