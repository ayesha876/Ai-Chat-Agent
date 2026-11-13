/**
 * Owner alerts for AI replies that could not reach the customer (Phase 7). The chat stays with
 * the AI (it answers normally once the customer writes again); the owner only needs to know
 * that this message got no answer, so they can reply from the WhatsApp Business app.
 */
import type { Adapters } from '../adapters/index.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logEventSafe } from '../db/repos/eventLog.js';
import { logger } from '../logger.js';

const SNIPPET_CHARS = 80;

const who = (c: Pick<Conversation, 'waId' | 'customerName'>) => (c.customerName ? `${c.customerName} (${c.waId})` : c.waId);

const quote = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return ` Customer: "${t.length > SNIPPET_CHARS ? `${t.slice(0, SNIPPET_CHARS - 3)}...` : t}"`;
};

async function send(adapters: Adapters, conversationId: number, kind: string, text: string): Promise<void> {
  try {
    await adapters.alerts.sendText(text);
  } catch (err) {
    logger.error({ err, conversationId, kind }, 'owner notice failed');
    await logEventSafe('owner_alert_failed', conversationId, { kind, text });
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
