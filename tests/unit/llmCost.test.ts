import { describe, expect, it } from 'vitest';
import { llmCostUsd, rateFor } from '../../src/core/llmCost.js';

const rates = { 'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 } };

describe('llmCostUsd', () => {
  it('prices uncached, cache read, cache write and output tokens separately', () => {
    const usage = {
      model: 'claude-haiku-5-5',
      inputTokens: 1_000_000 + 2_000_000 + 4_000_000,
      cachedTokens: 2_000_000,
      cacheWriteTokens: 4_000_000,
      outputTokens: 1_000_000,
      thinkingTokens: 0,
    };
    // 1M x 0.10 + 2M x 0.01 + 4M x 0.125 + 1M x 0.50
    expect(llmCostUsd(usage, rates)).toBeCloseTo(0.1 + 0.02 + 0.5 + 0.5, 10);
  });

  it('returns null for a model without a rate', () => {
    expect(llmCostUsd({ model: 'gemini-3.6-flash', inputTokens: 1, cachedTokens: 0, outputTokens: 1, thinkingTokens: 0 }, rates)).toBeNull();
  });

  it('matches a dated model id to its base rate', () => {
    expect(rateFor('claude-haiku-5-5-20261101', rates)).toEqual(rates['claude-haiku-5-5']);
    expect(rateFor('claude-haiku-5', rates)).toBeNull();
  });
});
