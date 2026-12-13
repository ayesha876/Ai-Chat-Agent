/** Tells the owner once when a customer stops in the middle of an order. The customer gets no message. */
import type { Adapters } from '../adapters/index.js';
import { businesses, requiredFields } from '../business/registry.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logger } from '../logger.js';
import { ORDER_FIELDS, type OrderDraft, missingFields, withPhoneFallback } from './orderExtraction.js';

const MAX_VALUE_CHARS = 120;
const oneLine = (value: string | number) => String(value).replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE_CHARS);

export function formatAbandonedOrder(convo: Conversation, draft: OrderDraft): string {
  const order = withPhoneFallback(draft, convo.waId);
  const known = ORDER_FIELDS.flatMap((f) => (order[f] === undefined ? [] : [`${f}: ${oneLine(order[f])}`]));
  const missing = missingFields(order, requiredFields(convo.businessId));
  const brand = convo.businessId ? ` (${businesses[convo.businessId].brandName})` : '';
  return [
    `Order adhoora reh gaya${brand}: ${oneLine(convo.customerName ?? 'Customer')} (${convo.waId})`,
    `Customer ne ${rules.order.abandoned_minutes} minute se jawab nahi diya.`,
    known.join(', '),
    missing.length > 0 ? `Baqi: ${missing.join(', ')}` : 'Sirf confirm karna baqi hai.',
  ].join('\n');
}

/** Returns how many notices went out. Tests pass `now`. */
export async function notifyAbandonedOrders(adapters: Adapters, now: Date = new Date()): Promise<number> {
  const { abandoned_minutes: minutes, draft_expiry_hours: hours } = rules.order;
  let sent = 0;
  for (;;) {
    const found = await conversations.claimAbandonedDraft(now, minutes, hours);
    if (!found) return sent;
    try {
      await adapters.alerts.sendText(formatAbandonedOrder(found.convo, found.draft as OrderDraft));
      sent++;
    } catch (err) {
      logger.error({ err, conversationId: found.convo.id }, 'unfinished order notice failed, it is tried again later');
      await conversations.releaseAbandonedDraft(found.convo.id);
      return sent; // The alert channel is down: the rest waits for the next run.
    }
  }
}
