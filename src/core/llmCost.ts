/**
 * LLM cost estimate per call, from token usage and rules.yaml cost.llm_rates (USD per million tokens).
 * Unknown model -> null (no guessed price).
 */
import type { LLMUsage } from '../adapters/llm/types.js';

export interface LlmRate {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

const PER_MILLION = 1_000_000;

/** Matches "claude-haiku-5-5" and also a returned id with a suffix such as "claude-haiku-5-5-20261101". */
export function rateFor(model: string, rates: Readonly<Record<string, LlmRate>>): LlmRate | null {
  if (rates[model]) return rates[model];
  const key = Object.keys(rates).find((k) => model.startsWith(`${k}-`));
  return key ? (rates[key] ?? null) : null;
}

export function llmCostUsd(usage: LLMUsage, rates: Readonly<Record<string, LlmRate>>): number | null {
  const rate = rateFor(usage.model, rates);
  if (!rate) return null;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - usage.cachedTokens - cacheWrite);
  return (
    (uncached * rate.input +
      usage.cachedTokens * rate.cache_read +
      cacheWrite * rate.cache_write +
      usage.outputTokens * rate.output) /
    PER_MILLION
  );
}
