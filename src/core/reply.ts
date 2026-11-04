/**
 * Generates and sends the AI reply for a conversation:
 *   read receipt + typing -> last N messages as history -> LLM (validated JSON, 1 retry)
 *   -> human-like pause -> race guard -> send -> store -> act on "handoff" / "order_complete".
 *
 * Failure policy: a customer must never be left in a dead chat without the owner knowing.
 *  - LLM output still invalid after the retry -> silent handoff (nothing sent, owner alerted).
 *  - Send fails -> handoff (owner alerted). A send is never blindly retried here: after a 5xx
 *    Meta may already have delivered it (the Graph client retries only provably-unsent calls).
 *  - Bookkeeping after a successful send (store, log) may fail without skipping the
 *    handoff/order action, and audit logging on failure paths never blocks the owner alert.
 */
import type { Adapters } from '../adapters/index.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { type EventKind, logEvent } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { decide } from './agent.js';
import type { AgentDecision } from './agentOutput.js';
import { humanDelayMs } from './delay.js';
import { toChatTurns } from './history.js';
import { systemPrompt } from './prompt.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Audit log that never throws: used where a DB blip must not abort the reply or the owner alert. */
async function safeLog(kind: EventKind, conversationId: number, data: object): Promise<void> {
  await logEvent(kind, conversationId, data).catch((err: unknown) =>
    logger.error({ err, kind, conversationId }, 'could not write event_log'),
  );
}

/** Read receipt + typing indicator. Cosmetic: a failure must never block the reply. */
async function showTyping(adapters: Adapters, conversationId: number, wamid: string): Promise<void> {
  try {
    await adapters.messaging.markReadWithTyping(wamid);
  } catch (err) {
    await safeLog('read_typing_failed', conversationId, { wamid, error: (err as Error).message });
  }
}

/** Switches the chat to the owner and alerts them. No-op if the owner already has it. */
async function handOff(
  adapters: Adapters,
  convo: Conversation,
  reason: string,
  detail: string,
  lastCustomerText: string,
): Promise<void> {
  if (!(await conversations.handOffIfAi(convo.id, reason))) return;
  // Alert first: the owner hearing about it matters more than the audit row.
  await adapters.alerts
    .sendHandoffAlert({
      customerName: convo.customerName ?? undefined,
      phone: convo.waId,
      source: convo.entrySource,
      reason: detail,
      summary: lastCustomerText,
    })
    .catch((err: unknown) => logger.error({ err, conversationId: convo.id }, 'handoff alert failed'));
  await safeLog('mode_change', convo.id, { from: 'ai', to: 'human', reason, detail });
}

async function applyAction(adapters: Adapters, convo: Conversation, d: AgentDecision, lastText: string): Promise<void> {
  if (d.action === 'handoff') {
    await safeLog('ai_handoff', convo.id, { reason: d.handoffReason });
    await handOff(adapters, convo, 'ai_handoff', d.handoffReason ?? 'unspecified', lastText);
  } else if (d.action === 'order_complete') {
    // Phase 6 writes this to the order sheet.
    await safeLog('order_complete', convo.id, { order: d.order });
  }
}

/** Stores the sent AI message and logs it. Failures are logged, never thrown (the message is already out). */
async function recordSent(conversationId: number, wamid: string, reply: string, meta: object): Promise<void> {
  try {
    await messages.insertIfNew({
      conversationId,
      wamid,
      direction: 'out',
      sender: 'ai',
      type: 'text',
      body: reply,
      sentAt: new Date(),
    });
  } catch (err) {
    logger.error({ err, conversationId, wamid }, 'reply sent but could not be stored');
  }
  await safeLog('reply_sent', conversationId, { wamid, ...meta });
}

async function isOwnerHandling(conversationId: number): Promise<boolean> {
  const c = await conversations.findById(conversationId);
  return !c || c.mode !== 'ai';
}

export async function replyToCustomer(adapters: Adapters, conversationId: number, replyToWamid: string): Promise<void> {
  const startedAt = Date.now();
  if (await isOwnerHandling(conversationId)) {
    // Owner took over before we even started: skip the LLM call and the read receipt.
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_llm', replyToWamid });
    return;
  }
  await showTyping(adapters, conversationId, replyToWamid);

  const history = toChatTurns(await messages.recentForConversation(conversationId, rules.agent.history_messages));
  const lastCustomerText = history.filter((t) => t.sender === 'customer').at(-1)?.text ?? '';
  const result = await decide(adapters.llm, { systemPrompt: systemPrompt(), history });

  const convo = await conversations.findById(conversationId);
  if (!convo) return;
  if (!result.ok) {
    await safeLog('llm_failed', conversationId, { replyToWamid, reason: result.reason, failures: result.failures });
    await handOff(adapters, convo, `ai_${result.reason}`, `AI output unusable (${result.reason})`, lastCustomerText);
    return;
  }
  if (result.failures.length) await safeLog('llm_retry', conversationId, { replyToWamid, failures: result.failures });

  const { decision } = result;
  await sleep(humanDelayMs(decision.reply, Date.now() - startedAt, rules.agent.reply_delay, env.NODE_ENV === 'test'));

  // Race guard: the owner may have taken over while we were generating. Re-check right before sending.
  if (await isOwnerHandling(conversationId)) {
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_send', replyToWamid });
    return;
  }

  let wamid: string;
  try {
    ({ wamid } = await adapters.messaging.sendText(convo.waId, decision.reply));
  } catch (err) {
    await safeLog('reply_failed', conversationId, { replyToWamid, error: (err as Error).message });
    await handOff(adapters, convo, 'ai_send_failed', 'AI reply could not be sent', lastCustomerText);
    return;
  }

  await recordSent(conversationId, wamid, decision.reply, {
    replyToWamid,
    action: decision.action,
    attempts: result.attempts,
    historyMessages: history.length,
    usage: result.usage,
    ms: Date.now() - startedAt,
  });
  await applyAction(adapters, convo, decision, lastCustomerText);
}
