/**
 * Generates and sends the reply for a customer turn (run by the reply worker after debounce):
 *   no-reply check ("ok"/"thanks" -> read only)
 *   -> handoff rules (rules.yaml; match -> canned holding reply + owner, no LLM call)
 *   -> read receipt + typing -> last N messages -> LLM (validated JSON, 1 retry)
 *   -> order plan -> human-like pause -> race guards (incl. 24h window, Phase 7) -> send ONE message
 *   -> store message + order in ONE transaction -> owner alerts / handoff.
 * While the owner has paused the AI ("pause" command) nothing is sent: the turn is held and
 * the job runs again after "resume".
 *
 * Failure policy: a customer must never be left in a dead chat without the owner knowing.
 *  - LLM output still invalid after the retry -> silent handoff (nothing sent, owner alerted).
 *  - Send fails -> handoff (owner alerted). A send is never blindly retried here: after a 5xx
 *    Meta may already have delivered it (the Graph client retries only provably-unsent calls).
 *  - Bookkeeping after a successful send (store, log) may fail without skipping the
 *    handoff/order action, and audit logging on failure paths never blocks the owner alert.
 */
import type { Adapters } from '../adapters/index.js';
import { GraphApiError } from '../adapters/messaging/graphClient.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { type Db, withTransaction } from '../db/pool.js';
import { logEventSafe as safeLog } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import { isAiPaused } from '../db/repos/settings.js';
import type { HistoryMessage } from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { decide } from './agent.js';
import type { AgentDecision } from './agentOutput.js';
import { humanDelayMs } from './delay.js';
import { toChatTurns } from './history.js';
import { beginSend } from './inflight.js';
import { handOff } from './mode.js';
import { currentTurn, decideNoReply } from './noReply.js';
import { type OrderPlan, notifyOrder, planOrder, saveOrder } from './orders.js';
import { notifyWindowClosed } from './ownerNotices.js';
import { systemPrompt } from './prompt.js';
import { type RuleMatch, matchHandoffRule } from './ruleEngine.js';
import { WINDOW_CLOSED_CODE, isServiceWindowOpen } from './windows.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 'paused': the owner paused the AI ("pause"); the job is kept and runs after "resume".
 * 'window_closed': the customer's 24h window closed (Phase 7): nothing sent, owner alerted, chat stays AI.
 */
export type ReplyOutcome = 'sent' | 'no_reply' | 'dropped' | 'superseded' | 'handed_off' | 'paused' | 'window_closed';

export interface ReplyOptions {
  /**
   * Debounce check (Phase 3): false once a newer customer message arrived, so this reply
   * is stale and must not be sent. The newer job answers everything in one message.
   */
  isCurrent?: () => Promise<boolean>;
}

/** Read receipt + typing indicator. Cosmetic: a failure must never block the reply. */
async function showTyping(adapters: Adapters, conversationId: number, wamid: string): Promise<void> {
  try {
    await adapters.messaging.markReadWithTyping(wamid);
  } catch (err) {
    await safeLog('read_typing_failed', conversationId, { wamid, error: (err as Error).message });
  }
}

/** After the reply went out: order follow-up (alerts) and the AI's handoff. */
async function applyAction(
  adapters: Adapters,
  convo: Conversation,
  d: AgentDecision,
  plan: OrderPlan,
  saved: boolean,
  turnTexts: readonly string[],
): Promise<void> {
  if (saved) {
    await notifyOrder(adapters, convo, plan);
  } else if (plan.kind !== 'none') {
    // The reply is already out but the order was not saved: the owner must know.
    const who = `${convo.customerName ?? convo.waId} (${convo.waId})`;
    await adapters.alerts
      .sendText(`Could not save order details for ${who}. Please check the chat. AI saw: ${JSON.stringify(d.order ?? {})}`)
      .catch((e: unknown) => logger.error({ err: e, conversationId: convo.id }, 'order failure alert failed'));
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

async function isOwnerHandling(conversationId: number): Promise<boolean> {
  const c = await conversations.findById(conversationId);
  return !c || c.mode !== 'ai';
}

/** Owner paused the AI for every chat: hold this turn (nothing sent, the job stays queued). */
async function heldByPause(conversationId: number, replyToWamid: string, stage: string): Promise<boolean> {
  if (!(await isAiPaused())) return false;
  await safeLog('reply_held', conversationId, { reason: 'ai_paused', stage, replyToWamid });
  return true;
}

/**
 * Meta only accepts our plain messages inside the customer's 24h window (Phase 7). Closed ->
 * log it and tell the owner; the chat stays with the AI. True if closed.
 */
async function windowClosed(
  adapters: Adapters,
  conversationId: number,
  replyToWamid: string,
  stage: string,
  lastCustomerText: string,
): Promise<boolean> {
  const c = await conversations.findById(conversationId);
  if (!c || isServiceWindowOpen(c.serviceWindowExpiresAt, new Date(), rules.windows.safety_minutes)) return false;
  await safeLog('reply_window_closed', conversationId, { stage, replyToWamid, windowExpiredAt: c.serviceWindowExpiresAt });
  await notifyWindowClosed(adapters, c, lastCustomerText);
  return true;
}

async function stopBeforeSend(adapters: Adapters, d: Delivery, opts: ReplyOptions): Promise<ReplyOutcome | null> {
  const { convo, replyToWamid } = d;
  if (await heldByPause(convo.id, replyToWamid, 'before_send')) return 'paused';
  // Race guard: the owner may have taken over while we were generating. Re-check right before sending.
  if (await isOwnerHandling(convo.id)) {
    await safeLog('reply_dropped', convo.id, { reason: 'mode_is_human', stage: 'before_send', replyToWamid });
    return 'dropped';
  }
  if (opts.isCurrent && !(await opts.isCurrent())) {
    await safeLog('reply_superseded', convo.id, { replyToWamid });
    return 'superseded';
  }
  if (await windowClosed(adapters, convo.id, replyToWamid, 'before_send', d.lastCustomerText)) return 'window_closed';
  return null;
}

/** Saved together with the sent message (same transaction), e.g. the order it confirms. */
type Persist = (tx: Db, wamid: string) => Promise<unknown>;

/**
 * Stores the sent message and, in the SAME transaction, whatever it confirms (`persist`), so a
 * crash can never keep one without the other. Returns false on failure; never throws (the
 * message is already out).
 */
async function storeSent(conversationId: number, wamid: string, text: string, persist?: Persist): Promise<boolean> {
  try {
    await withTransaction(async (tx) => {
      await messages.insertIfNew(
        { conversationId, wamid, direction: 'out', sender: 'ai', type: 'text', body: text, sentAt: new Date() },
        tx,
      );
      if (persist) await persist(tx, wamid);
    });
    return true;
  } catch (err) {
    logger.error({ err, conversationId, wamid }, 'reply sent but could not be stored');
    return false;
  }
}

/**
 * The owner typed while our message was on its way (the one window no check can close).
 * Both messages went out; flag it so the overlap is visible in the log.
 */
async function flagOverlap(conversationId: number, sendStartedAt: Date, wamid: string): Promise<void> {
  const c = await conversations.findById(conversationId).catch(() => null);
  if (c?.mode === 'human' && c.lastOwnerMsgAt && c.lastOwnerMsgAt.getTime() >= sendStartedAt.getTime() - 1000) {
    await safeLog('reply_overlapped_owner', conversationId, { wamid });
  }
}

interface Delivery {
  convo: Conversation;
  text: string;
  replyToWamid: string;
  startedAt: number;
  lastCustomerText: string;
  meta: object;
  persist?: Persist;
}

/**
 * The send call failed. Meta's 131047 means the 24h window closed (our clock can lag Meta's):
 * same as the window check, the chat stays AI and the owner is told. Anything else -> handoff.
 */
async function onSendError(adapters: Adapters, d: Delivery, err: unknown): Promise<ReplyOutcome> {
  const { convo } = d;
  if (err instanceof GraphApiError && err.metaCode === WINDOW_CLOSED_CODE) {
    await safeLog('reply_window_closed', convo.id, { stage: 'send', replyToWamid: d.replyToWamid, error: err.message });
    await notifyWindowClosed(adapters, convo, d.lastCustomerText);
    return 'window_closed';
  }
  await safeLog('reply_failed', convo.id, { replyToWamid: d.replyToWamid, error: (err as Error).message });
  await handOff(adapters, convo, 'ai_send_failed', 'AI reply could not be sent', d.lastCustomerText);
  return 'handed_off';
}

/**
 * Shared send path for AI and rule replies: human-like pause -> race guards -> send ->
 * store -> log. Returns the wamid, or the outcome that stopped it.
 */
async function deliver(
  adapters: Adapters,
  d: Delivery,
  opts: ReplyOptions,
): Promise<{ wamid: string; stored: boolean } | { outcome: ReplyOutcome }> {
  const { convo } = d;
  await sleep(humanDelayMs(d.text, Date.now() - d.startedAt, rules.agent.reply_delay, env.NODE_ENV === 'test'));
  const stop = await stopBeforeSend(adapters, d, opts);
  if (stop) return { outcome: stop };

  const sendStartedAt = new Date();
  const endSend = beginSend(convo.waId, d.text); // an echo of this text now is ours, not a takeover
  try {
    let wamid: string;
    try {
      ({ wamid } = await adapters.messaging.sendText(convo.waId, d.text));
    } catch (err) {
      return { outcome: await onSendError(adapters, d, err) };
    }
    const stored = await storeSent(convo.id, wamid, d.text, d.persist);
    await safeLog('reply_sent', convo.id, { wamid, replyToWamid: d.replyToWamid, ...d.meta, ms: Date.now() - d.startedAt });
    await flagOverlap(convo.id, sendStartedAt, wamid);
    return { wamid, stored };
  } finally {
    endSend();
  }
}

/** A handoff rule matched: canned holding reply in the customer's script (no LLM), then the owner. */
async function replyByRule(
  adapters: Adapters,
  convo: Conversation,
  match: RuleMatch,
  turnTexts: readonly string[],
  replyToWamid: string,
  startedAt: number,
  opts: ReplyOptions,
): Promise<ReplyOutcome> {
  await safeLog('rule_triggered', convo.id, { rule: match.rule, phrase: match.phrase, language: match.language });
  const lastCustomerText = turnTexts.at(-1) ?? '';
  const holding = rules.handoff_rules.holding_replies[match.language].trim();
  if (holding) {
    await showTyping(adapters, convo.id, replyToWamid);
    const meta = { action: 'handoff', source: 'rule', rule: match.rule };
    const r = await deliver(adapters, { convo, text: holding, replyToWamid, startedAt, lastCustomerText, meta }, opts);
    if ('outcome' in r) return r.outcome;
  } else if (await heldByPause(convo.id, replyToWamid, 'before_handoff')) {
    return 'paused';
  } else if (await isOwnerHandling(convo.id)) {
    return 'dropped';
  }
  await handOff(adapters, convo, `rule:${match.rule}`, match.reason, lastCustomerText);
  return 'handed_off';
}

export async function replyToCustomer(
  adapters: Adapters,
  conversationId: number,
  replyToWamid: string,
  opts: ReplyOptions = {},
): Promise<ReplyOutcome> {
  const startedAt = Date.now();
  if (await heldByPause(conversationId, replyToWamid, 'before_llm')) return 'paused';
  if (await isOwnerHandling(conversationId)) {
    // Owner took over before we even started: skip the LLM call and the read receipt.
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_llm', replyToWamid });
    return 'dropped';
  }

  const rows = await messages.recentForConversation(conversationId, rules.agent.history_messages);
  if (await skipIfNoReplyNeeded(adapters, conversationId, rows, replyToWamid)) return 'no_reply';
  const turnTexts = toChatTurns(currentTurn(rows).turn).map((t) => t.text);
  const lastCustomerText = turnTexts.at(-1) ?? '';

  const convo = await conversations.findById(conversationId);
  if (!convo) return 'dropped';
  // Late turns (after resume, "ai <number>", auto-return): no LLM call if Meta would reject the reply anyway.
  if (await windowClosed(adapters, conversationId, replyToWamid, 'before_llm', lastCustomerText)) return 'window_closed';
  const match = matchHandoffRule(turnTexts, rules.handoff_rules.rules);
  if (match) return replyByRule(adapters, convo, match, turnTexts, replyToWamid, startedAt, opts);

  await showTyping(adapters, conversationId, replyToWamid);
  const history = toChatTurns(rows);
  const result = await decide(adapters.llm, { systemPrompt: systemPrompt(), history });
  if (!result.ok) {
    await safeLog('llm_failed', conversationId, { replyToWamid, reason: result.reason, failures: result.failures });
    await handOff(adapters, convo, `ai_${result.reason}`, `AI output unusable (${result.reason})`, lastCustomerText);
    return 'handed_off';
  }
  if (result.failures.length) await safeLog('llm_retry', conversationId, { replyToWamid, failures: result.failures });

  const { decision } = result;
  const meta = {
    action: decision.action,
    attempts: result.attempts,
    historyMessages: history.length,
    turnMessages: turnTexts.length,
    usage: result.usage,
  };
  // Worked out BEFORE sending, saved in the same transaction as the sent message (Phase 6).
  const plan = await planOrder(convo, decision, turnTexts);
  const persist: Persist = (tx, wamid) => saveOrder(convo, plan, wamid, tx);
  const sent = await deliver(
    adapters,
    { convo, text: decision.reply, replyToWamid, startedAt, lastCustomerText, meta, persist },
    opts,
  );
  if ('outcome' in sent) return sent.outcome;
  await applyAction(adapters, convo, decision, plan, sent.stored, turnTexts);
  return decision.action === 'handoff' ? 'handed_off' : 'sent';
}
