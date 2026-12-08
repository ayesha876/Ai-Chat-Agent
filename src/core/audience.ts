/**
 * Phase 5B: who the bot answers.
 *
 * At the webhook (inboundGate, inside the message's transaction, no API calls):
 *   ignored number                 -> stored, never answered
 *   message from a FB/IG ad        -> the number is a customer (no check), even a saved contact
 *   saved contact on owner's phone -> stored, not answered (unless an ad or the owner made it a customer)
 * (Group messages are dropped earlier, in core/inbound.ts.)
 *
 * In the reply worker (screenTurn, before the no-reply check and the AI), once per number:
 *   stored verdict                 -> reused, nothing runs again
 *   chat the AI already answered   -> customer (chats from before Phase 5B)
 *   customer keyword, product code or clear product word of any business -> customer (free)
 *   otherwise ONE classifier call  -> customer / personal / supplier / courier; unclear or error = customer
 */
import type { ClassifierProvider } from '../adapters/llm/classifier.js';
import type { BusinessId } from '../business/ids.js';
import { clearlyNamed } from '../business/routing.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import { type Db, pool } from '../db/pool.js';
import * as audience from '../db/repos/audience.js';
import type { AudienceVerdict } from '../db/repos/audience.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { recordAiUsage } from './aiLimits.js';
import { llmCostUsd } from './llmCost.js';
import { normalizeCloser } from './noReply.js';
import { containsPhrase } from './ruleEngine.js';

export type InboundGate = { reply: true } | { reply: false; reason: 'ignored' | 'saved_contact' };

export async function inboundGate(waId: string, fromAd: boolean, adDetail: string | null, db: Db): Promise<InboundGate> {
  if (fromAd && !(await audience.isIgnored(waId, db))) {
    await audience.markCustomer(waId, 'ad', adDetail, db);
    return { reply: true };
  }
  return replyGate(waId, db);
}

/**
 * May the bot answer this number at all? Checked when a message arrives AND again in the reply
 * worker, because a reply can also be queued without a new message (auto-return, "ai <number>").
 */
export async function replyGate(waId: string, db: Db = pool): Promise<InboundGate> {
  const { ignored, savedContact } = await audience.getBlocks(waId, db);
  if (ignored) return { reply: false, reason: 'ignored' };
  if (savedContact && rules.audience.skip_saved_contacts) return { reply: false, reason: 'saved_contact' };
  return { reply: true };
}

/** Free check: a product code or a shopping word means "customer". Returns what matched, or null. */
export function customerKeyword(
  texts: readonly string[],
  cfg: { product_code_pattern: string; customer_keywords: readonly string[] } = rules.audience,
): string | null {
  const codeRe = new RegExp(cfg.product_code_pattern, 'i');
  for (const text of texts) {
    const code = codeRe.exec(text);
    if (code) return code[0];
  }
  const normalized = texts.map(normalizeCloser);
  return cfg.customer_keywords.find((k) => normalized.some((t) => containsPhrase(t, k))) ?? null;
}

/** `business` is set only when the classifier ran for this turn (null = it could not tell). */
export interface ScreenedTurn {
  verdict: AudienceVerdict;
  business?: BusinessId | null;
}

async function classify(classifier: ClassifierProvider, conversationId: number, texts: readonly string[]): Promise<ScreenedTurn> {
  try {
    const { label, business, usage } = await classifier.classify(texts, env.BRAND_NAME);
    await recordAiUsage(conversationId, usage);
    await logEventSafe('audience_classified', conversationId, {
      label,
      business,
      classifier: classifier.name,
      usage,
      costUsd: usage ? llmCostUsd(usage, rules.cost.llm_rates) : null,
    });
    const kind = label === 'unclear' ? 'customer' : label;
    return { verdict: { kind, decidedBy: 'classifier', detail: label }, business };
  } catch (err) {
    // Never leave a possible customer unanswered because the check failed.
    logger.error({ err, conversationId }, 'audience classifier failed: treating as customer');
    await recordAiUsage(conversationId, null, 1);
    await logEventSafe('audience_classifier_failed', conversationId, { error: (err as Error).message });
    return { verdict: { kind: 'customer', decidedBy: 'fallback', detail: 'classifier_error' }, business: null };
  }
}

/** The audience of this chat's number, deciding (and storing) it on the first turn only. */
export async function screenTurn(
  classifier: ClassifierProvider,
  convo: { id: number; waId: string },
  turnTexts: readonly string[],
): Promise<ScreenedTurn> {
  const stored = await audience.getVerdict(convo.waId);
  if (stored) return { verdict: stored };

  let screened: ScreenedTurn;
  if (await messages.hasAiMessage(convo.id)) {
    screened = { verdict: { kind: 'customer', decidedBy: 'existing_chat', detail: null } };
  } else {
    const keyword = customerKeyword(turnTexts) ?? clearlyNamed(turnTexts)[0];
    screened = keyword
      ? { verdict: { kind: 'customer', decidedBy: 'keyword', detail: keyword } }
      : await classify(classifier, convo.id, turnTexts);
  }
  // Two workers racing on the same number: the first stored verdict wins.
  return { ...screened, verdict: await audience.setVerdictIfNew(convo.waId, screened.verdict) };
}
