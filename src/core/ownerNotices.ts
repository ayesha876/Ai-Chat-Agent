/**
 * Owner alerts for AI replies that could not reach the customer (Phase 7). The chat stays with
 * the AI (it answers normally once the customer writes again); the owner only needs to know
 * that this message got no answer, so they can reply from the WhatsApp Business app.
 */
import type { Adapters } from '../adapters/index.js';
import type { Conversation } from '../db/repos/conversations.js';
import { hasRecentEvent, logEventSafe } from '../db/repos/eventLog.js';
import { logger } from '../logger.js';
import type { LimitReached } from './rateLimit.js';

const SNIPPET_CHARS = 80;
/** At most one "too many messages" notice in this many hours (per chat, or for the total limit). */
const RATE_NOTICE_HOURS = 1;
/** Notices being sent right now: messages that arrive together must not each send one. */
const noticesInProgress = new Set<string>();

const who = (c: Pick<Conversation, 'waId' | 'customerName'>) => (c.customerName ? `${c.customerName} (${c.waId})` : c.waId);

const quote = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return ` Customer: "${t.length > SNIPPET_CHARS ? `${t.slice(0, SNIPPET_CHARS - 3)}...` : t}"`;
};

async function send(adapters: Adapters, conversationId: number, kind: string, text: string): Promise<boolean> {
  try {
    await adapters.alerts.sendText(text);
    return true;
  } catch (err) {
    logger.error({ err, conversationId, kind }, 'owner notice failed');
    await logEventSafe('owner_alert_failed', conversationId, { kind, text });
    return false;
  }
}

/** The 24h window closed: the AI may not send a plain message any more. */
export async function notifyWindowClosed(adapters: Adapters, c: Conversation, lastCustomerText: string): Promise<void> {
  await send(
    adapters,
    c.id,
    'window_closed',
    `${who(c)}: 24h window band ho gaya, AI jawab nahi bhej sakta. WhatsApp Business app se reply karein.${quote(lastCustomerText)}`,
  );
}

/** Meta reported an AI message as failed (not delivered). */
export async function notifyDeliveryFailed(adapters: Adapters, c: Conversation, codes: readonly number[]): Promise<void> {
  const code = codes.length ? ` (Meta error ${codes.join(', ')})` : '';
  await send(
    adapters,
    c.id,
    'delivery_failed',
    `${who(c)}: AI ka message deliver nahi hua${code}. Chat check karein aur app se reply karein.`,
  );
}

/** Messages above the rate limit get no AI answer: the owner must know that someone may be waiting. */
export async function notifyRateLimited(adapters: Adapters, c: Conversation, limit: NonNullable<LimitReached>): Promise<void> {
  await logEventSafe('rate_limited', c.id, { kind: limit });
  const notice = limit === 'sender' ? 'sender_limit_notice' : 'total_limit_notice';
  const chatId = limit === 'sender' ? c.id : null;
  const key = `${notice}:${chatId}`;
  if (noticesInProgress.has(key)) return;
  noticesInProgress.add(key);
  try {
    if (await hasRecentEvent(notice, chatId, RATE_NOTICE_HOURS)) return;
    const text =
      limit === 'sender'
        ? `${who(c)} bohat zyada messages bhej raha hai. Kuch messages ka jawab AI nahi dega. Chat check karein.`
        : 'Ek minute mein bohat zyada messages aaye. Kuch customers ko AI ne jawab nahi diya. Chats check karein.';
    // Only a notice that went out counts, so a failed one is tried again with the next message.
    if (await send(adapters, c.id, notice, text)) await logEventSafe(notice, c.id);
  } finally {
    noticesInProgress.delete(key);
  }
}
