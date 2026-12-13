/**
 * Asks the LLM for a decision and validates it.
 * Policy: one retry on invalid JSON (or a temporary LLM error that survived the
 * provider's own retries; permanent errors are not retried). If that also fails,
 * the caller hands off silently.
 * With a guard (a business with a price calculator) a draft with a price that did not come from the
 * calculator counts as a failed attempt too; the retry is told what was wrong.
 */
import { type CompletionInput, type LLMProvider, type LLMUsage, addUsage } from '../adapters/llm/types.js';
import { rules } from '../config/rules.js';
import { logger } from '../logger.js';
import { type AgentDecision, parseAgentOutput } from './agentOutput.js';
import type { AttemptGuard } from './quoteSession.js';

export const MAX_ATTEMPTS = 2; // first try + one retry

export interface FailedAttempt {
  attempt: number;
  kind: 'invalid_output' | 'llm_error' | 'price_guard';
  error: string;
  /** Start of the raw output, for debugging invalid JSON. */
  sample?: string;
}

export type AgentResult =
  | { ok: true; decision: AgentDecision; usage: LLMUsage; attempts: number; failures: FailedAttempt[] }
  | { ok: false; reason: FailedAttempt['kind']; usage: LLMUsage | null; failures: FailedAttempt[] };

const SAMPLE_CHARS = 300;

/** A very large prompt usually means the knowledge file or history grew too much (and costs more). */
function warnIfPromptTooBig(usage: LLMUsage): void {
  const limit = rules.cost.llm_prompt_warn_tokens;
  if (usage.inputTokens > limit) {
    logger.warn({ promptTokens: usage.inputTokens, limit, model: usage.model }, 'llm prompt is very large');
  }
}

/** `newAttempt` gives every attempt its own calculator and check, so a refused draft leaves nothing behind. */
export async function decide(llm: LLMProvider, input: CompletionInput, newAttempt?: () => AttemptGuard): Promise<AgentResult> {
  const failures: FailedAttempt[] = [];
  let usage: LLMUsage | null = null;
  let correction: string | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const guard = newAttempt?.();
      const completion = await llm.complete({ ...input, ...(guard?.tool && { tool: guard.tool }), ...(correction && { correction }) });
      warnIfPromptTooBig(completion.usage);
      usage = usage ? addUsage(usage, completion.usage) : completion.usage;
      const parsed = parseAgentOutput(completion.text);
      const sample = completion.text.slice(0, SAMPLE_CHARS);
      if (!parsed.ok) {
        failures.push({ attempt, kind: 'invalid_output', error: parsed.error, sample });
        continue;
      }
      const problems = guard?.check(parsed.decision) ?? [];
      if (problems.length === 0) return { ok: true, decision: parsed.decision, usage, attempts: attempt, failures };
      correction = problems.join('; ');
      failures.push({ attempt, kind: 'price_guard', error: correction, sample });
    } catch (err) {
      failures.push({ attempt, kind: 'llm_error', error: (err as Error).message });
      // A permanent error (bad key, bad request) will not fix itself: hand off now instead of retrying.
      if ((err as { retryable?: unknown }).retryable === false) break;
    }
  }
  const last = failures[failures.length - 1];
  return { ok: false, reason: last?.kind ?? 'llm_error', usage, failures };
}
