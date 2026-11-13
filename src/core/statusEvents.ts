/**
 * Message status webhooks (sent / delivered / read / failed):
 *  - delivery status on the stored message (Phase 1)
 *  - pricing -> message_costs + free tier alerts (Phase 7)
 *  - Meta's free entry point (ad) window expiry -> conversations (Phase 7)
 *  - an AI message reported failed -> owner alert once; error 131047 = 24h window closed (Phase 7)
 */
import type { Adapters } from '../adapters/index.js';
import * as conversations from '../db/repos/conversations.js';
import { logEvent } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import type { AppliedStatus } from '../db/repos/messages.js';
import type { StatusEvent } from '../webhook/types.js';
import { recordPricing } from './costTracking.js';
import { notifyDeliveryFailed, notifyWindowClosed } from './ownerNotices.js';
import { WINDOW_CLOSED_CODE, statusErrorCodes } from './windows.js';

const FREE_ENTRY_POINT_ORIGIN = 'referral_conversion';

async function conversationIdFor(e: StatusEvent, applied: AppliedStatus | null): Promise<number | null> {
  if (applied) return applied.conversationId;
  return (await conversations.findByWaId(e.recipient))?.id ?? null;
}

/** Meta's real expiry of the free ad window replaces our estimate. */
async function updateFreeWindow(e: StatusEvent, conversationId: number | null): Promise<void> {
  const expiresAt = e.conversation?.expiresAt;
  if (!conversationId || !expiresAt || e.conversation?.originType !== FREE_ENTRY_POINT_ORIGIN) return;
  if (await conversations.setFreeWindowExpiry(conversationId, expiresAt)) {
    await logEvent('free_window_updated', conversationId, { wamid: e.wamid, expiresAt: expiresAt.toISOString() });
  }
}

/** An AI message did not reach the customer: tell the owner once. */
async function onAiMessageFailed(adapters: Adapters, e: StatusEvent, conversationId: number): Promise<void> {
  const convo = await conversations.findById(conversationId);
  if (!convo) return;
  const codes = statusErrorCodes(e.errors);
  if (codes.includes(WINDOW_CLOSED_CODE)) {
    await logEvent('reply_window_closed', conversationId, { stage: 'status', wamid: e.wamid, codes });
    await notifyWindowClosed(adapters, convo, '');
    return;
  }
  await logEvent('reply_delivery_failed', conversationId, { wamid: e.wamid, codes });
  await notifyDeliveryFailed(adapters, convo, codes);
}

/**
 * A failed status for a message we have not stored yet (it can beat our own insert right after
 * the send call). Only 131047 is alerted: the window is closed whoever sent the message.
 */
async function onUnmatchedFailure(adapters: Adapters, e: StatusEvent, conversationId: number | null): Promise<void> {
  if (e.status !== 'failed' || !conversationId || !statusErrorCodes(e.errors).includes(WINDOW_CLOSED_CODE)) return;
  const convo = await conversations.findById(conversationId);
  if (!convo) return;
  await logEvent('reply_window_closed', conversationId, { stage: 'status_unmatched', wamid: e.wamid });
  await notifyWindowClosed(adapters, convo, '');
}

export async function handleStatus(adapters: Adapters, e: StatusEvent): Promise<void> {
  const applied = await messages.applyStatus(e.wamid, e.status, e.pricing);
  if (!applied) await logEvent('status_unmatched', null, { wamid: e.wamid, status: e.status });
  const conversationId = await conversationIdFor(e, applied);

  // Alerts FIRST: "failed" is already committed above, so if a later step threw, Meta's retry
  // would no longer see a new failure and the owner would never hear about it.
  if (applied?.becameFailed && applied.sender === 'ai') await onAiMessageFailed(adapters, e, applied.conversationId);
  if (!applied) await onUnmatchedFailure(adapters, e, conversationId);

  // Idempotent bookkeeping: safe to redo when Meta retries after an error here.
  if (e.pricing) {
    await recordPricing(adapters, { wamid: e.wamid, conversationId, recipient: e.recipient, pricing: e.pricing, pricedAt: e.timestamp });
  }
  await updateFreeWindow(e, conversationId);
}
