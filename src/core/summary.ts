/**
 * Rolling summary of long chats. The AI sees the summary plus every message after it, so no message
 * is ever missing: once 20 messages have collected, all but the last 10 move into the summary.
 * Runs after the reply was sent. If it fails, the messages stay as they are and the next reply tries again.
 */
import type { Adapters } from '../adapters/index.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { aiLimitReached, recordAiUsage } from './aiLimits.js';
import { toChatTurns } from './history.js';
import { llmCostUsd } from './llmCost.js';

const KEEP_MESSAGES = 10;
const SUMMARIZE_AT = 20;
/** Most messages sent to the AI or summarized at once (e.g. while summaries fail). */
export const MAX_UNSUMMARIZED = 40;

/** Never throws: the customer already has the reply. */
export async function refreshSummary(adapters: Adapters, conversationId: number): Promise<void> {
  try {
    const convo = await conversations.findById(conversationId);
    if (!convo?.businessId) return;
    const rows = await messages.notSummarized(convo.id, convo.businessId, convo.summaryUntilId, MAX_UNSUMMARIZED);
    if (rows.length < SUMMARIZE_AT || (await aiLimitReached(adapters, convo.id))) return;
    const old = rows.slice(0, -KEEP_MESSAGES);
    const untilId = old.at(-1)?.id;
    const { text, usage } = await adapters.summarizer.summarize(convo.summary, toChatTurns(old)).catch(async (err: unknown) => {
      await recordAiUsage(convo.id, null, 1);
      throw err;
    });
    await recordAiUsage(convo.id, usage);
    if (!text || untilId === undefined) return;
    const saved = await conversations.setSummary(convo, text, untilId);
    const costUsd = usage && llmCostUsd(usage, rules.cost.llm_rates);
    await logEventSafe('summary_updated', convo.id, { saved, messages: old.length, usage, costUsd });
  } catch (err) {
    logger.error({ err, conversationId }, 'chat summary failed');
    await logEventSafe('summary_failed', conversationId, { error: (err as Error).message });
  }
}
