import { describe, expect, it } from 'vitest';
import { type CostCounts, type CostRow, countCosts, estimateCost, formatCostReport, thresholdsCrossed } from '../../src/core/costs.js';

const row = (billable: boolean, category: string, type: string, n = 1): CostRow => ({ billable, category, type, count: n });

describe('countCosts: groups Meta pricing rows', () => {
  it('splits free (by type) and billable (by category), counts service messages for the free tier', () => {
    const c = countCosts([
      row(false, 'service', 'free_customer_service', 7),
      row(false, 'referral_conversion', 'free_entry_point', 2),
      row(true, 'service', 'regular', 3),
      row(true, 'marketing', 'regular', 1),
    ]);
    expect(c).toEqual({
      total: 13,
      free: 9,
      billable: 4,
      freeByType: { free_customer_service: 7, free_entry_point: 2 },
      billableByCategory: { service: 3, marketing: 1 },
      serviceMessages: 10,
    });
  });

  it('empty input -> zeros', () => {
    expect(countCosts([])).toMatchObject({ total: 0, free: 0, billable: 0, serviceMessages: 0 });
  });
});

describe('estimateCost: rates from rules.yaml, never guessed', () => {
  it('nothing billable -> 0 even without rates', () => {
    expect(estimateCost({}, {})).toEqual({ amount: 0, missingRates: [] });
  });

  it('all rates set -> amount', () => {
    expect(estimateCost({ service: 3, marketing: 1 }, { service: 2.5, marketing: 10 })).toEqual({ amount: 17.5, missingRates: [] });
  });

  it('a billable category without a rate -> no amount, names the missing rate', () => {
    expect(estimateCost({ service: 3 }, { service: null })).toEqual({ amount: null, missingRates: ['service'] });
    expect(estimateCost({ utility: 1 }, {})).toEqual({ amount: null, missingRates: ['utility'] });
  });
});

describe('thresholdsCrossed: free tier alerts', () => {
  it('returns every threshold reached, lowest first', () => {
    expect(thresholdsCrossed(799, [1000, 800])).toEqual([]);
    expect(thresholdsCrossed(800, [1000, 800])).toEqual([800]);
    expect(thresholdsCrossed(1200, [800, 1000])).toEqual([800, 1000]);
  });
});

const counts = (over: Partial<CostCounts>): CostCounts => ({
  total: 0,
  free: 0,
  billable: 0,
  freeByType: {},
  billableByCategory: {},
  serviceMessages: 0,
  ...over,
});

describe('formatCostReport: one short owner message', () => {
  const opts = { freeTierLimit: 1000, currency: 'PKR' };

  it('rate not set', () => {
    const text = formatCostReport(
      { today: counts({ total: 12, free: 12, serviceMessages: 12 }), month: counts({ total: 340, free: 335, billable: 5, billableByCategory: { service: 5 }, serviceMessages: 338 }) },
      { ...opts, rates: { service: null } },
    );
    expect(text).toBe(
      [
        'Cost (aaj | is mahine):',
        'Messages: 12 | 340',
        'Free: 12 | 335',
        'Billable: 0 | 5 (service 5)',
        'Free tier: 338/1000 service messages is mahine',
        'Estimated: rate not set (service)',
      ].join('\n'),
    );
  });

  it('nothing billable -> PKR 0; rates set -> amount', () => {
    const zero = formatCostReport({ today: counts({}), month: counts({}) }, { ...opts, rates: {} });
    expect(zero.split('\n').at(-1)).toBe('Estimated: PKR 0 | PKR 0');
    const paid = formatCostReport(
      { today: counts({ billable: 1, billableByCategory: { service: 1 } }), month: counts({ billable: 4, billableByCategory: { service: 4 } }) },
      { ...opts, rates: { service: 2.25 } },
    );
    expect(paid.split('\n').at(-1)).toBe('Estimated: PKR 2.25 | PKR 9');
  });
});
