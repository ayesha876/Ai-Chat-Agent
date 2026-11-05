/**
 * Generates and sends the AI reply for a conversation (run by the reply worker after debounce):
 *   no-reply check ("ok"/"thanks" -> read only) -> read receipt + typing -> last N messages
 *   -> LLM (validated JSON, 1 retry) -> human-like pause -> race guard + "still the newest
 *   turn?" -> send ONE message -> store -> order draft / handoff.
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
import type { HistoryMessage } from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { decide } from './agent.js';
import type { AgentDecision } from './agentOutput.js';
import { humanDelayMs } from './delay.js';
import { toChatTurns } from './history.js';
import { currentTurn, decideNoReply } from './noReply.js';
import { trackOrder } from './orders.js';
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

async function applyAction(
  adapters: Adapters,
  convo: Conversation,
  d: AgentDecision,
  turnTexts: readonly string[],
): Promise<void> {
  try {
    await trackOrder(adapters, convo, d, turnTexts);
  } catch (err) {
    // The reply is already out; make sure the owner knows the order details were not saved.
    logger.error({ err, conversationId: convo.id, order: d.order }, 'order tracking failed');
    if (d.action === 'order_complete' || d.order) {
      const who = `${convo.customerName ?? convo.waId} (${convo.waId})`;
      await adapters.alerts
        .sendText(`Could not save order details for ${who}. Please check the chat. AI saw: ${JSON.stringify(d.order ?? {})}`)
        .catch((e: unknown) => logger.error({ err: e, conversationId: convo.id }, 'order failure alert failed'));
    }
  }
  if (d.action === 'handoff') {
    await safeLog('ai_handoff', convo.id, { reason: d.handoffReason });
    await handOff(adapters, convo, 'ai_handoff', d.handoffReason ?? 'unspecified', turnTexts.at(-1) ?? '');
  }
}

/** "ok" / "thanks" / 👍 after we answered: mark read, spend no LLM call, send nothing. */
async function skipIfNoReplyNeeded(
  adapters: Adapters,
  conversationId: number,
  rows: readonly HistoryMessage[],
  replyToWamid: string,
): Promise<boolean> {
  const { turn, lastBusiness } = currentTurn(rows);
  const orderInProgress =
    (await conversations.getOrderDraft(conversationId, rules.order.draft_expiry_hours)) !== null;
  const verdict = decideNoReply(turn, lastBusiness, rules.no_reply.phrases, { orderInProgress });
  if (!verdict.skip) return false;
  await adapters.messaging
    .markRead(replyToWamid)
    .catch((err: unknown) => logger.warn({ err, conversationId }, 'mark read failed'));
  await safeLog('no_reply_needed', conversationId, { reason: verdict.reason, replyToWamid, messages: turn.length });
  return true;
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

export type ReplyOutcome = 'sent' | 'no_reply' | 'dropped' | 'superseded' | 'handed_off';

export interface ReplyOptions {
  /**
   * Debounce check (Phase 3): false once a newer customer message arrived, so this reply
   * is stale and must not be sent. The newer job answers everything in one message.
   */
  isCurrent?: () => Promise<boolean>;
}

async function stopBeforeSend(conversationId: number, replyToWamid: string, opts: ReplyOptions): Promise<ReplyOutcome | null> {
  // Race guard: the owner may have taken over while we were generating. Re-check right before sending.
  if (await isOwnerHandling(conversationId)) {
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_send', replyToWamid });
    return 'dropped';
  }
  if (opts.isCurrent && !(await opts.isCurrent())) {
    await safeLog('reply_superseded', conversationId, { replyToWamid });
    return 'superseded';
  }
  return null;
}

export async function replyToCustomer(
  adapters: Adapters,
  conversationId: number,
  replyToWamid: string,
  opts: ReplyOptions = {},
): Promise<ReplyOutcome> {
  const startedAt = Date.now();
  if (await isOwnerHandling(conversationId)) {
    // Owner took over before we even started: skip the LLM call and the read receipt.
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_llm', replyToWamid });
    return 'dropped';
  }

  const rows = await messages.recentForConversation(conversationId, rules.agent.history_messages);
  if (await skipIfNoReplyNeeded(adapters, conversationId, rows, replyToWamid)) return 'no_reply';
  await showTyping(adapters, conversationId, replyToWamid);

  const history = toChatTurns(rows);
  const turnTexts = toChatTurns(currentTurn(rows).turn).map((t) => t.text);
  const lastCustomerText = turnTexts.at(-1) ?? '';
  const result = await decide(adapters.llm, { systemPrompt: systemPrompt(), history });

  const convo = await conversations.findById(conversationId);
  if (!convo) return 'dropped';
  if (!result.ok) {
    await safeLog('llm_failed', conversationId, { replyToWamid, reason: result.reason, failures: result.failures });
    await handOff(adapters, convo, `ai_${result.reason}`, `AI output unusable (${result.reason})`, lastCustomerText);
    return 'handed_off';
  }
  if (result.failures.length) await safeLog('llm_retry', conversationId, { replyToWamid, failures: result.failures });

  const { decision } = result;
  await sleep(humanDelayMs(decision.reply, Date.now() - startedAt, rules.agent.reply_delay, env.NODE_ENV === 'test'));
  const stop = await stopBeforeSend(conversationId, replyToWamid, opts);
  if (stop) return stop;

  let wamid: string;
  try {
    ({ wamid } = await adapters.messaging.sendText(convo.waId, decision.reply));
  } catch (err) {
    await safeLog('reply_failed', conversationId, { replyToWamid, error: (err as Error).message });
    await handOff(adapters, convo, 'ai_send_failed', 'AI reply could not be sent', lastCustomerText);
    return 'handed_off';
  }

  await recordSent(conversationId, wamid, decision.reply, {
    replyToWamid,
    action: decision.action,
    attempts: result.attempts,
    historyMessages: history.length,
    turnMessages: turnTexts.length,
    usage: result.usage,
    ms: Date.now() - startedAt,
  });
  await applyAction(adapters, convo, decision, turnTexts);
  return decision.action === 'handoff' ? 'handed_off' : 'sent';
}
