/**
 * Keeps the chat's order draft up to date after each AI reply and validates it on
 * "order_complete". Fields typed by the customer (phone/city/quantity) are only picked up
 * once an order is actually in progress, only fill fields that are still empty, and are
 * never taken from questions, so "Lahore delivery?" neither starts nor changes a draft.
 *
 * Three steps, so the order is saved atomically with the sent confirmation (Phase 6):
 *   planOrder()   before sending: works out what the reply means for the order (reads only)
 *   saveOrder()   after sending, in the SAME transaction that stores the sent message:
 *                 draft update, or a pending `orders` row for the sheet writer
 *   notifyOrder() after commit: owner alert for an order the AI closed too early
 */
import type { Adapters } from '../adapters/index.js';
import { businesses, requiredFields } from '../business/registry.js';
import { rules } from '../config/rules.js';
import type { Db } from '../db/pool.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logEvent } from '../db/repos/eventLog.js';
import * as ordersRepo from '../db/repos/orders.js';
import { logger } from '../logger.js';
import { pricingOf } from '../pricing/store.js';
import type { AgentDecision } from './agentOutput.js';
import { catalogValue, readCatalog } from './catalogValue.js';
import {
  type OrderDraft,
  type OrderField,
  fromCustomerText,
  fromModelOrder,
  isEmptyDraft,
  mergeDrafts,
  missingFields,
  withPhoneFallback,
} from './orderExtraction.js';
import { knowledgeText } from './prompt.js';

export type OrderOutcome = 'none' | 'draft_updated' | 'completed' | 'incomplete';

export type OrderPlan =
  | { kind: 'none' }
  | { kind: 'draft'; draft: OrderDraft }
  /** `highValue`: the order is, or can be, above the business's limit, so the owner takes over. */
  | { kind: 'complete'; order: OrderDraft; highValue?: number }
  | { kind: 'incomplete'; order: OrderDraft; missing: OrderField[] };

const NONE: OrderPlan = { kind: 'none' };
const sameDraft = (a: OrderDraft, b: OrderDraft) => JSON.stringify(a) === JSON.stringify(b);

/** The order's value: from the price calculator, or else from the catalogue prices. */
function withValue(convo: Conversation, order: OrderDraft): { order: OrderDraft; highValue?: number } {
  const id = convo.businessId;
  if (!id) return { order };
  const value = pricingOf[id] ? null : catalogValue(order, readCatalog(knowledgeText(id)));
  const valued = value && value.exact !== null ? { ...order, quoted_total: value.exact } : order;
  const limit = businesses[id].highValuePkr;
  const amount = valued.quoted_total ?? value?.most ?? 0;
  return { order: valued, ...(limit !== null && amount > limit && { highValue: amount }) };
}

/** What this AI reply means for the order. Reads the current draft; writes nothing. */
export async function planOrder(
  convo: Conversation,
  decision: AgentDecision,
  customerTexts: readonly string[],
  /** Details from the price calculator: they win over everything else. */
  ordered?: OrderDraft,
  db?: Db,
): Promise<OrderPlan> {
  const existing = ((await conversations.getOrderDraft(convo.id, rules.order.draft_expiry_hours, db)) ?? {}) as OrderDraft;
  const fromModel = fromModelOrder(decision.order);
  const inProgress = !isEmptyDraft(existing) || !isEmptyDraft(fromModel) || decision.action === 'order_complete';
  if (!inProgress) return NONE;

  // Precedence: the AI's fields > what we already have > fields read from the customer's text.
  // Text-derived values only FILL gaps, so "do you deliver to Lahore?" can't overwrite a city.
  const merged = mergeDrafts(fromCustomerText(customerTexts, rules.order.cities), existing, fromModel);

  if (decision.action !== 'order_complete') {
    return sameDraft(merged, existing) ? NONE : { kind: 'draft', draft: merged };
  }
  // Printing details of an earlier, unfinished order must not survive into this one.
  const { print_type: _type, print_size: _size, quoted_total: _total, with_owner: _old, ...details } = merged;
  const order = withPhoneFallback(mergeDrafts(details, ordered), convo.waId);
  const missing = missingFields(order, requiredFields(convo.businessId));
  return missing.length > 0 ? { kind: 'incomplete', order, missing } : { kind: 'complete', ...withValue(convo, order) };
}

/**
 * Applies the plan inside the caller's transaction (the one storing the sent confirmation
 * `replyWamid`). A completed order becomes a pending `orders` row for the sheet writer.
 */
export async function saveOrder(convo: Conversation, plan: OrderPlan, replyWamid: string, tx: Db): Promise<OrderOutcome> {
  switch (plan.kind) {
    case 'none':
      return 'none';
    case 'draft':
      await conversations.setOrderDraft(convo.id, plan.draft, tx);
      await logEvent('order_draft_updated', convo.id, { order: plan.draft }, tx);
      return 'draft_updated';
    case 'incomplete':
      // The AI said "done" too early. Keep collecting; notifyOrder() tells the owner.
      await conversations.setOrderDraft(convo.id, plan.order, tx);
      await logEvent('order_incomplete', convo.id, { order: plan.order, missing: plan.missing }, tx);
      return 'incomplete';
    case 'complete':
      await ordersRepo.insertPending(
        {
          conversationId: convo.id,
          businessId: convo.businessId,
          replyWamid,
          order: plan.order,
          source: convo.entrySource,
          adId: convo.referral?.source_id ?? null,
          handledBy: 'ai',
        },
        tx,
      );
      await logEvent('order_complete', convo.id, { order: plan.order }, tx);
      await conversations.setOrderDraft(convo.id, null, tx);
      return 'completed';
  }
}

/** After commit: an order the AI closed with fields missing must reach the owner. */
export async function notifyOrder(adapters: Adapters, convo: Conversation, plan: OrderPlan): Promise<void> {
  if (plan.kind !== 'incomplete') return;
  await adapters.alerts
    .sendText(`Order from ${convo.customerName ?? convo.waId} (${convo.waId}) is missing: ${plan.missing.join(', ')}`)
    .catch((err: unknown) => logger.error({ err, conversationId: convo.id }, 'order alert failed'));
}
