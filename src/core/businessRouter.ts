/**
 * Gives each chat its business (wood or printing share one WhatsApp number). First match wins:
 *   ad in a business's ads.yaml (core/inbound.ts) -> free keywords -> ONE classifier call
 *   -> one fixed question -> still unclear: the owner.
 * The result is stored on the chat. A routed chat moves to the other business only when the customer
 * clicks that business's ad, clearly names its products with no order in progress, or the owner
 * sends "switch <number> <business>". Clear words that are not enough to move it alert the owner.
 */
import type { Adapters } from '../adapters/index.js';
import type { Classification, ClassifierProvider } from '../adapters/llm/classifier.js';
import { type BusinessId, toBusinessId } from '../business/ids.js';
import { businesses } from '../business/registry.js';
import { businessForText, clearlyNamed } from '../business/routing.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import { type Db, withTransaction } from '../db/pool.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { hasRecentEvent, logEvent, logEventSafe } from '../db/repos/eventLog.js';
import { logger } from '../logger.js';
import { recordAiUsage } from './aiLimits.js';
import { llmCostUsd } from './llmCost.js';

export type RoutedBy = 'ad' | 'keyword' | 'classifier' | 'owner';

/** At most one "customer mentions the other business" alert per chat in this many hours. */
const MENTION_ALERT_HOURS = 24;
/** After "switch", keywords do not move the chat for this many hours: the owner's choice stands. */
const OWNER_CHOICE_HOURS = 24;
const OWNER_SWITCH = 'business_set_by_owner';

/**
 * Sets the chat's business in the caller's transaction, if it still is `convo.businessId` (a newer
 * ad click or owner command wins). Returns the chat as it is stored now.
 */
export async function assignBusiness(convo: Conversation, to: BusinessId, by: RoutedBy, tx: Db): Promise<Conversation> {
  if (convo.businessId === to) return convo;
  const draft = await conversations.getOrderDraft(convo.id, rules.order.draft_expiry_hours, tx);
  const changed = await conversations.setBusiness(convo.id, convo.businessId, to, tx);
  if (changed) {
    const kind = by === 'owner' ? OWNER_SWITCH : convo.businessId ? 'business_switched' : 'business_routed';
    await logEvent(kind, convo.id, { from: convo.businessId, to, by, ...(draft ? { droppedDraft: draft } : {}) }, tx);
  }
  return (await conversations.findById(convo.id, tx)) ?? convo;
}

const assign = (convo: Conversation, to: BusinessId, by: RoutedBy) =>
  withTransaction((tx) => assignBusiness(convo, to, by, tx));

/** The customer clearly names the other business, but the chat must not be moved automatically. */
async function alertMention(adapters: Adapters, convo: Conversation, named: BusinessId): Promise<void> {
  if (await hasRecentEvent('business_mention', convo.id, MENTION_ALERT_HOURS)) return;
  const who = convo.customerName ? `${convo.customerName} (${convo.waId})` : convo.waId;
  try {
    await adapters.alerts.sendText(
      `${who} is in a ${convo.businessId} chat but also asks about ${named}. To move it: switch ${convo.waId} ${named}`,
    );
  } catch (err) {
    // Not logged as sent, so the next mention tries again.
    logger.error({ err, conversationId: convo.id }, 'business mention alert failed');
    return;
  }
  await logEventSafe('business_mention', convo.id, { current: convo.businessId, named });
}

/** Free step: keywords only. Returns the chat with its (new) business, or still unrouted. */
export async function routeByKeywords(adapters: Adapters, convo: Conversation, texts: readonly string[]): Promise<Conversation> {
  if (!convo.businessId) {
    const found = businessForText(texts);
    return found ? assign(convo, found, 'keyword') : convo;
  }
  const named = clearlyNamed(texts);
  const other = named.find((b) => b !== convo.businessId);
  if (!other || (await hasRecentEvent(OWNER_SWITCH, convo.id, OWNER_CHOICE_HOURS))) return convo;
  const orderInProgress = (await conversations.getOrderDraft(convo.id, rules.order.draft_expiry_hours)) !== null;
  if (named.length === 1 && !orderInProgress) return assign(convo, other, 'keyword');
  await alertMention(adapters, convo, other);
  return convo;
}

async function classifyBusiness(
  classifier: ClassifierProvider,
  convo: Conversation,
  texts: readonly string[],
): Promise<Classification['business']> {
  try {
    const { business, usage } = await classifier.classify(texts, env.BRAND_NAME);
    await recordAiUsage(convo.id, usage);
    await logEventSafe('business_classified', convo.id, {
      business,
      classifier: classifier.name,
      usage,
      costUsd: usage ? llmCostUsd(usage, rules.cost.llm_rates) : null,
    });
    return toBusinessId(business);
  } catch (err) {
    // The fixed question still follows, so a failed check costs the customer nothing.
    logger.error({ err, conversationId: convo.id }, 'business classifier failed');
    await recordAiUsage(convo.id, null, 1);
    await logEventSafe('business_classifier_failed', convo.id, { error: (err as Error).message });
    return null;
  }
}

/**
 * Paid step for a chat the keywords could not route. `hint` is the business from the audience
 * check if that ran for this same turn (undefined = it did not run), so one turn never costs two calls.
 */
export async function routeByClassifier(
  adapters: Adapters,
  convo: Conversation,
  texts: readonly string[],
  hint: BusinessId | null | undefined,
): Promise<Conversation> {
  if (convo.businessId) return convo;
  const found = hint === undefined ? await classifyBusiness(adapters.classifier, convo, texts) : hint;
  return found ? assign(convo, found, 'classifier') : convo;
}

export const isAiEnabled = (convo: Conversation): boolean => convo.businessId !== null && businesses[convo.businessId].aiEnabled;
