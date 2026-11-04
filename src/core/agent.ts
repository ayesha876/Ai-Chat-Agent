/**
 * Asks the LLM for a decision and validates it.
 * Policy: one retry on invalid JSON (or a temporary LLM error that survived the
 * provider's own retries; permanent errors are not retried). If that also fails,
 * the caller hands off silently.
 */
import type { CompletionInput, LLMProvider, LLMUsage } from '../adapters/llm/types.js';
import { type AgentDecision, parseAgentOutput } from './agentOutput.js';

export const MAX_ATTEMPTS = 2; // first try + one retry

export interface FailedAttempt {
  attempt: number;
  kind: 'invalid_output' | 'llm_error';
  error: string;
  /** Start of the raw output, for debugging invalid JSON. */
  sample?: string;
}

export type AgentResult =
  | { ok: true; decision: AgentDecision; usage: LLMUsage; attempts: number; failures: FailedAttempt[] }
  | { ok: false; reason: 'invalid_output' | 'llm_error'; failures: FailedAttempt[] };

const SAMPLE_CHARS = 300;

export async function decide(llm: LLMProvider, input: CompletionInput): Promise<AgentResult> {
  const failures: FailedAttempt[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const completion = await llm.complete(input);
      const parsed = parseAgentOutput(completion.text);
      if (parsed.ok) return { ok: true, decision: parsed.decision, usage: completion.usage, attempts: attempt, failures };
      failures.push({ attempt, kind: 'invalid_output', error: parsed.error, sample: completion.text.slice(0, SAMPLE_CHARS) });
    } catch (err) {
      failures.push({ attempt, kind: 'llm_error', error: (err as Error).message });
      // A permanent error (bad key, bad request) will not fix itself: hand off now instead of retrying.
      if ((err as { retryable?: unknown }).retryable === false) break;
    }
  }
  const last = failures[failures.length - 1];
  return { ok: false, reason: last?.kind ?? 'llm_error', failures };
}
