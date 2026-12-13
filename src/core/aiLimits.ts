/**
 * Daily AI limits (rules.yaml limits), counted per day in admin.timezone for both businesses:
 *  - AI calls per customer: at the limit that chat goes to the owner.
 *  - tokens of all chats: the owner is told at 80%; at 100% no AI runs until midnight and chats go to the owner.
 * Checked before each turn, so the turn that reaches a limit is still finished.
 */
import type { Adapters } from '../adapters/index.js';
import type { LLMUsage } from '../adapters/llm/types.js';
import { rules } from '../config/rules.js';
import * as llmUsage from '../db/repos/llmUsage.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import * as messageCosts from '../db/repos/messageCosts.js';
import { logger } from '../logger.js';
import { llmCostUsd } from './llmCost.js';

const WARN_PERCENT = 80;

export interface AiLimit {
  rule: 'customer_ai_limit' | 'daily_ai_limit';
  reason: string;
}

/** Never throws. `failedCalls` = calls that gave no answer (their tokens are unknown). */
export async function recordAiUsage(conversationId: number, usage: LLMUsage | null, failedCalls = 0): Promise<void> {
  const calls = (usage ? (usage.calls ?? 1) : 0) + failedCalls;
  if (calls === 0) return;
  const row = {
    calls,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cachedTokens: usage?.cachedTokens ?? 0,
    costUsd: (usage && llmCostUsd(usage, rules.cost.llm_rates)) ?? 0,
  };
  await llmUsage
    .record(conversationId, row)
    .catch((err: unknown) => logger.error({ err, conversationId }, 'could not save the AI usage'));
}

/** "2026-12-08" in the business time zone. */
const dayKey = (now: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: rules.admin.timezone }).format(now);

/** Once per day per step; a failed alert is tried again on the next message. */
async function alertBudget(adapters: Adapters, used: number, percent: number, now: Date): Promise<void> {
  const day = dayKey(now);
  if (!(await messageCosts.claimAlert(day, percent))) return;
  const limit = rules.limits.ai_tokens_per_day;
  const text =
    percent >= 100
      ? `AI ki aaj ki limit poori ho gayi (100%, ${limit} tokens). AI raat 12 baje tak band hai, chats aap ke paas aayengi.`
      : `AI ki aaj ki limit ka ${percent}% use ho gaya (${used}/${limit} tokens). 100% par AI raat 12 baje tak band ho jayega.`;
  try {
    await adapters.alerts.sendText(text);
    await logEventSafe('ai_budget_alert', null, { percent, used, limit });
  } catch (err) {
    logger.error({ err, percent }, 'daily AI limit alert failed');
    await messageCosts.releaseAlert(day, percent);
  }
}

/** The limit this chat has reached today, or null if the AI may answer. */
export async function aiLimitReached(adapters: Adapters, conversationId: number, now: Date = new Date()): Promise<AiLimit | null> {
  const { ai_tokens_per_day: maxTokens, ai_calls_per_customer_per_day: maxCalls } = rules.limits;
  const [tokens, calls] = await Promise.all([
    llmUsage.tokensToday(now, rules.admin.timezone),
    llmUsage.callsToday(conversationId, now, rules.admin.timezone),
  ]);
  if (tokens >= maxTokens) {
    await alertBudget(adapters, tokens, 100, now);
    return { rule: 'daily_ai_limit', reason: 'AI limit for today is used up' };
  }
  if (tokens * 100 >= maxTokens * WARN_PERCENT) await alertBudget(adapters, tokens, WARN_PERCENT, now);
  return calls >= maxCalls ? { rule: 'customer_ai_limit', reason: `More than ${maxCalls} AI calls today in this chat` } : null;
}
