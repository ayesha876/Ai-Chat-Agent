/**
 * Keeps the chat's order draft up to date after each AI reply and validates it on
 * "order_complete". Fields typed by the customer (phone/city/quantity) are only picked up
 * once an order is actually in progress, only fill fields that are still empty, and are
 * never taken from questions, so "Lahore delivery?" neither starts nor changes a draft.
 */
import type { Adapters } from '../adapters/index.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logEvent } from '../db/repos/eventLog.js';
import { logger } from '../logger.js';
import type { AgentDecision } from './agentOutput.js';
import {
  type OrderDraft,
  fromCustomerText,
  fromModelOrder,
  isEmptyDraft,
  mergeDrafts,
  missingFields,
  withPhoneFallback,
} from './orderExtraction.js';

export type OrderOutcome = 'none' | 'draft_updated' | 'completed' | 'incomplete';

const sameDraft = (a: OrderDraft, b: OrderDraft) => JSON.stringify(a) === JSON.stringify(b);

export async function trackOrder(
  adapters: Adapters,
  convo: Conversation,
  decision: AgentDecision,
  customerTexts: readonly string[],
): Promise<OrderOutcome> {
  const existing = ((await conversations.getOrderDraft(convo.id, rules.order.draft_expiry_hours)) ?? {}) as OrderDraft;
  const fromModel = fromModelOrder(decision.order);
  const inProgress = !isEmptyDraft(existing) || !isEmptyDraft(fromModel) || decision.action === 'order_complete';
  if (!inProgress) return 'none';

  // Precedence: the AI's fields > what we already have > fields read from the customer's text.
  // Text-derived values only FILL gaps, so "do you deliver to Lahore?" can't overwrite a city.
  const merged = mergeDrafts(fromCustomerText(customerTexts, rules.order.cities), existing, fromModel);

  if (decision.action !== 'order_complete') {
    if (sameDraft(merged, existing)) return 'none';
    await conversations.setOrderDraft(convo.id, merged);
    await logEvent('order_draft_updated', convo.id, { order: merged });
    return 'draft_updated';
  }

  const order = withPhoneFallback(merged, convo.waId);
  const missing = missingFields(order, rules.order.required_fields);
  if (missing.length > 0) {
    // The AI said "done" too early. Keep collecting, and tell the owner so nothing is lost.
    await conversations.setOrderDraft(convo.id, order);
    await logEvent('order_incomplete', convo.id, { order, missing });
    await adapters.alerts
      .sendText(`Order from ${convo.customerName ?? convo.waId} (${convo.waId}) is missing: ${missing.join(', ')}`)
      .catch((err: unknown) => logger.error({ err, conversationId: convo.id }, 'order alert failed'));
    return 'incomplete';
  }

  // Phase 6 writes this to the order sheet.
  await logEvent('order_complete', convo.id, { order });
  await conversations.setOrderDraft(convo.id, null);
  return 'completed';
}
