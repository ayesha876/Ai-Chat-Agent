/**
 * Generates and sends the reply for a customer turn (run by the reply worker after debounce):
 *   daily AI limits (core/aiLimits.ts; reached -> holding reply + owner)
 *   -> who is writing (core/audience.ts) -> no-reply check ("ok"/"thanks" -> read only)
 *   -> business by keywords (core/businessRouter.ts) -> handoff rules (rules.yaml; match -> canned holding reply + owner, no LLM call)
 *   -> still no business: AI check, then one fixed question, then the owner
 *   -> read receipt + typing -> last N messages -> LLM (validated JSON, 1 retry)
 *      (printing: prices only from the calculator, every draft checked, see core/quoteSession.ts)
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
import type { BusinessId } from '../business/ids.js';
import { businesses, requiredFields } from '../business/registry.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { type Db, pool, withTransaction } from '../db/pool.js';
import { logEventSafe as safeLog } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import { isAiPaused } from '../db/repos/settings.js';
import type { AudienceVerdict } from '../db/repos/audience.js';
import type { HistoryMessage } from '../db/repos/messages.js';
import { logger } from '../logger.js';
import { pricingOf } from '../pricing/store.js';
import { decide } from './agent.js';
import { type AiLimit, aiLimitReached, recordAiUsage } from './aiLimits.js';
import { replyGate, screenTurn } from './audience.js';
import { isAiEnabled, routeByClassifier, routeByKeywords } from './businessRouter.js';
import type { AgentDecision } from './agentOutput.js';
import { humanDelayMs } from './delay.js';
import { llmCostUsd } from './llmCost.js';
import { toChatTurns } from './history.js';
import { beginSend } from './inflight.js';
import { type ReplyLanguage, detectLanguage } from './language.js';
import { TOO_MANY_PIECES, type TurnMessage, matchBusinessRule } from './businessHandoff.js';
import { describeOrder } from './handoffDetails.js';
import { handOff } from './mode.js';
import { currentTurn, decideNoReply } from './noReply.js';
import { type OrderDraft, fromModelOrder, mergeDrafts, missingFields, withPhoneFallback } from './orderExtraction.js';
import { type OrderPlan, notifyOrder, planOrder, saveOrder } from './orders.js';
import { notifyWindowClosed } from './ownerNotices.js';
import { knowledgeText, systemPrompt } from './prompt.js';
import { type QuoteSession, chatNotes, createQuoteSession } from './quoteSession.js';
import { type RuleMatch, matchHandoffRule } from './ruleEngine.js';
import { MAX_UNSUMMARIZED, refreshSummary } from './summary.js';
import { WINDOW_CLOSED_CODE, isServiceWindowOpen } from './windows.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** mode_reason for chats of personal / supplier / courier contacts (never auto-returned). */
export const NOT_CUSTOMER_REASON = 'not_customer';

/** Canned holding reply from rules.yaml in the customer's script; empty = hand off silently. */
const holdingReply = (language: ReplyLanguage): string => rules.handoff_rules.holding_replies[language].trim();

/** The business question is not repeated within this time: an unclear answer goes to the owner. */
const BUSINESS_QUESTION_MS = 24 * 3_600_000;

/**
 * 'paused': the owner paused the AI ("pause"); the job is kept and runs after "resume".
 * 'window_closed': the customer's 24h window closed (Phase 7): nothing sent, owner alerted, chat stays AI.
 */
export type ReplyOutcome =
  | 'sent'
  | 'no_reply'
  | 'dropped'
  | 'superseded'
  | 'handed_off'
  | 'paused'
  | 'window_closed'
  | 'not_customer';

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
  orderDetails?: string,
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
    await handOff(adapters, convo, 'ai_handoff', d.handoffReason ?? 'unspecified', turnTexts.at(-1) ?? '', orderDetails);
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

/**
 * Phase 5B: a personal, supplier or courier contact writing to the business number gets no
 * reply and no read receipt; the chat goes to the owner silently (no alert, never auto-returned).
 */
async function isNotCustomer(convo: Conversation, verdict: AudienceVerdict, replyToWamid: string): Promise<boolean> {
  if (verdict.kind === 'customer') return false;
  await conversations.setMode(convo.id, 'human', NOT_CUSTOMER_REASON);
  await safeLog('not_customer', convo.id, { kind: verdict.kind, decidedBy: verdict.decidedBy, replyToWamid });
  return true;
}

async function isOwnerHandling(conversationId: number): Promise<boolean> {
  const c = await conversations.findById(conversationId);
  return !c || c.mode !== 'ai';
}

/** Ignored number or saved contact: never answered, however the reply was queued. True if blocked. */
async function blockedNumber(convo: Conversation, replyToWamid: string, stage: string): Promise<boolean> {
  const gate = await replyGate(convo.waId);
  if (gate.reply) return false;
  await safeLog('reply_dropped', convo.id, { reason: gate.reason, stage, replyToWamid });
  return true;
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
  if (await blockedNumber(convo, replyToWamid, 'before_send')) return 'dropped';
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

/** Order details for the alert of a fixed rule. The alert is sent without them if they cannot be read. */
async function savedOrderDetails(convo: Conversation, code: string): Promise<string | undefined> {
  const pricing = convo.businessId && pricingOf[convo.businessId];
  if (!convo.businessId || !pricing) return undefined;
  const hours = rules.order.draft_expiry_hours;
  try {
    const [saved, order] = await Promise.all([
      conversations.getQuotes(convo.id, convo.businessId, hours),
      conversations.getOrderDraft(convo.id, hours),
    ]);
    return describeOrder({ pricing, saved: saved.at(-1), order: order as OrderDraft | null, code });
  } catch (err) {
    logger.error({ err, conversationId: convo.id }, 'order details for the handoff alert failed');
    return undefined;
  }
}

/** The customer wants more than was quoted: a later "yes" must not confirm the smaller quote. */
async function forgetQuotes(convo: Conversation): Promise<void> {
  if (!convo.businessId) return;
  await conversations
    .setQuotes(convo.id, convo.businessId, null)
    .catch((err: unknown) => logger.error({ err, conversationId: convo.id }, 'could not clear the old quotes'));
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
  const holding = holdingReply(match.language);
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
  await handOff(adapters, convo, `rule:${match.rule}`, match.reason, lastCustomerText, await savedOrderDetails(convo, match.rule));
  if (match.rule === TOO_MANY_PIECES) await forgetQuotes(convo);
  return 'handed_off';
}

interface Turn {
  texts: readonly string[];
  messages: readonly TurnMessage[];
  /** The customer's older messages. */
  earlierTexts: readonly string[];
  replyToWamid: string;
  startedAt: number;
}

/** Nothing could tell which business the customer needs: ask once, then leave it to the owner. */
async function askBusiness(adapters: Adapters, convo: Conversation, t: Turn, opts: ReplyOptions): Promise<ReplyOutcome> {
  const language = detectLanguage(t.texts);
  const askedAt = convo.businessAskedAt?.getTime() ?? 0;
  if (Date.now() - askedAt < BUSINESS_QUESTION_MS) {
    const match = { rule: 'business_unclear', reason: 'Not clear if the customer needs wood or printing', phrase: '', language };
    return replyByRule(adapters, convo, match, t.texts, t.replyToWamid, t.startedAt, opts);
  }
  await showTyping(adapters, convo.id, t.replyToWamid);
  const sent = await deliver(
    adapters,
    {
      convo,
      text: rules.routing.question[language],
      replyToWamid: t.replyToWamid,
      startedAt: t.startedAt,
      lastCustomerText: t.texts.at(-1) ?? '',
      meta: { action: 'ask_business', source: 'routing' },
      persist: (tx) => conversations.markBusinessAsked(convo.id, tx),
    },
    opts,
  );
  return 'outcome' in sent ? sent.outcome : 'sent';
}

/** The fixed steps before the AI: handoff rules, the business, and a business whose AI is off. */
async function routeOrAnswer(
  adapters: Adapters,
  current: Conversation,
  t: Turn,
  hint: BusinessId | null | undefined,
  opts: ReplyOptions,
): Promise<{ convo: Conversation; businessId: BusinessId } | { outcome: ReplyOutcome }> {
  const byRule = async (convo: Conversation, match: RuleMatch) => ({
    outcome: await replyByRule(adapters, convo, match, t.texts, t.replyToWamid, t.startedAt, opts),
  });
  const byKeyword = await routeByKeywords(adapters, current, t.texts);
  const match = matchHandoffRule(t.texts, rules.handoff_rules.rules);
  if (match) return byRule(byKeyword, match);

  const convo = await routeByClassifier(adapters, byKeyword, t.texts, hint);
  if (!convo.businessId) return { outcome: await askBusiness(adapters, convo, t, opts) };
  if (isAiEnabled(convo)) {
    const own = matchBusinessRule(t.messages, businesses[convo.businessId].handoff, t.earlierTexts);
    return own ? byRule(convo, own) : { convo, businessId: convo.businessId };
  }
  const language = detectLanguage(t.texts);
  return byRule(convo, { rule: `${convo.businessId}_ai_off`, reason: `New ${convo.businessId} enquiry`, phrase: '', language });
}

/** The messages the AI sees. With a summary (businesses with a price calculator): everything after it. */
function recentMessages(convo: Conversation): Promise<HistoryMessage[]> {
  const { id, businessId, summaryUntilId } = convo;
  return businessId && pricingOf[businessId]
    ? messages.recentForConversation(id, MAX_UNSUMMARIZED, pool, businessId, summaryUntilId)
    : messages.recentForConversation(id, rules.agent.history_messages, pool, businessId);
}

/** Price calculator and saved notes of the chat; nothing for a business without a calculator. */
async function loadQuoteSession(
  convo: Conversation,
  businessId: BusinessId,
  customerText: string,
): Promise<{ session?: QuoteSession; notes?: string; details?: (d?: AgentDecision) => string | undefined }> {
  const pricing = pricingOf[businessId];
  if (!pricing) return {};
  const hours = rules.order.draft_expiry_hours;
  const [saved, order] = await Promise.all([conversations.getQuotes(convo.id, businessId, hours), conversations.getOrderDraft(convo.id, hours)]);
  const detailsKnown = missingFields(withPhoneFallback(order ?? {}, convo.waId), requiredFields(businessId)).length === 0;
  const maxPieces = businesses[businessId].handoff?.maxPieces;
  const session = createQuoteSession(pricing, knowledgeText(businessId), saved, { detailsKnown, customerText, maxPieces });
  return {
    session,
    details: (d) => {
      const known = mergeDrafts(order as OrderDraft | null, fromModelOrder(d?.order));
      return describeOrder({ pricing, call: session.calls().at(-1), saved: saved.at(-1), order: known });
    },
    notes: chatNotes({ order, saved, pricing, summary: convo.summary }),
  };
}

/** A daily AI limit is reached: only the free checks run, then the holding reply and the owner. */
async function replyAtLimit(
  adapters: Adapters,
  convo: Conversation,
  limit: AiLimit,
  rows: readonly HistoryMessage[],
  t: Turn,
  opts: ReplyOptions,
): Promise<ReplyOutcome> {
  if (await skipIfNoReplyNeeded(adapters, convo.id, rows, t.replyToWamid)) return 'no_reply';
  if (await windowClosed(adapters, convo.id, t.replyToWamid, 'before_llm', t.texts.at(-1) ?? '')) return 'window_closed';
  const match = { ...limit, phrase: '', language: detectLanguage(t.texts) };
  return replyByRule(adapters, convo, match, t.texts, t.replyToWamid, t.startedAt, opts);
}

export async function replyToCustomer(
  adapters: Adapters,
  conversationId: number,
  replyToWamid: string,
  opts: ReplyOptions = {},
): Promise<ReplyOutcome> {
  const startedAt = Date.now();
  if (await heldByPause(conversationId, replyToWamid, 'before_llm')) return 'paused';
  const current = await conversations.findById(conversationId);
  if (!current || current.mode !== 'ai') {
    // Owner took over before we even started: skip the LLM call and the read receipt.
    await safeLog('reply_dropped', conversationId, { reason: 'mode_is_human', stage: 'before_llm', replyToWamid });
    return 'dropped';
  }

  let rows = await recentMessages(current);
  const turnRows = currentTurn(rows).turn;
  const turnTexts = toChatTurns(turnRows).map((t) => t.text);
  const lastCustomerText = turnTexts.at(-1) ?? '';
  if (await blockedNumber(current, replyToWamid, 'before_llm')) return 'dropped';
  const turnMessages = turnRows.map((m) => ({ type: m.type, text: m.body ?? '' }));
  const earlierTexts = rows.filter((m) => m.sender === 'customer' && !turnRows.includes(m)).map((m) => m.body ?? '');
  const turn: Turn = { texts: turnTexts, messages: turnMessages, earlierTexts, replyToWamid, startedAt };
  const limit = await aiLimitReached(adapters, conversationId);
  if (limit) return replyAtLimit(adapters, current, limit, rows, turn, opts);
  const screened = await screenTurn(adapters.classifier, current, turnTexts);
  if (await isNotCustomer(current, screened.verdict, replyToWamid)) return 'not_customer';
  if (await skipIfNoReplyNeeded(adapters, conversationId, rows, replyToWamid)) return 'no_reply';
  // Late turns (after resume, "ai <number>", auto-return): no LLM call if Meta would reject the reply anyway.
  if (await windowClosed(adapters, conversationId, replyToWamid, 'before_llm', lastCustomerText)) return 'window_closed';
  const routed = await routeOrAnswer(adapters, current, turn, screened.business, opts);
  if ('outcome' in routed) return routed.outcome;
  const { convo, businessId } = routed;
  // Moved to another business: the AI only sees that business's part of the chat.
  if (businessId !== current.businessId) rows = await recentMessages(convo);

  await showTyping(adapters, conversationId, replyToWamid);
  const history = toChatTurns(rows);
  const { session, notes, details } = await loadQuoteSession(convo, businessId, turnTexts.join('\n'));
  const input = { systemPrompt: systemPrompt(businessId), history, ...(notes && { notes }) };
  const result = await decide(adapters.llm, input, session?.newAttempt);
  await recordAiUsage(conversationId, result.usage, result.failures.filter((f) => f.kind === 'llm_error').length);
  if (!result.ok) {
    const costUsd = result.usage && llmCostUsd(result.usage, rules.cost.llm_rates);
    await safeLog('llm_failed', conversationId, { replyToWamid, reason: result.reason, failures: result.failures, usage: result.usage, costUsd });
    await handOff(adapters, convo, `ai_${result.reason}`, `AI output unusable (${result.reason})`, lastCustomerText, details?.());
    return 'handed_off';
  }
  if (result.failures.length) await safeLog('llm_retry', conversationId, { replyToWamid, failures: result.failures });

  const outcome = session?.outcome(result.decision);
  const decision = outcome?.decision ?? result.decision;
  // A handoff always sends the canned holding reply, not the AI's own wording: short, never a
  // question the AI will not be around to answer, and never a mention of the owner. One exception,
  // checked in core/quoteSession.ts: a printing-only price while the owner works out the rest.
  const isHandoff = decision.action === 'handoff';
  const replyText = isHandoff && !outcome?.ownWords ? holdingReply(detectLanguage(turnTexts)) : decision.reply;
  const meta = {
    action: decision.action,
    attempts: result.attempts,
    historyMessages: history.length,
    turnMessages: turnTexts.length,
    usage: result.usage,
    costUsd: llmCostUsd(result.usage, rules.cost.llm_rates),
    ...(isHandoff ? { aiReply: decision.reply } : {}),
    ...(session && { quotes: session.calls() }),
  };
  if (!replyText) {
    // Empty holding reply = silent handoff: nothing is sent, the owner is still alerted.
    if (await heldByPause(conversationId, replyToWamid, 'before_handoff')) return 'paused';
    if (await isOwnerHandling(conversationId)) return 'dropped';
    await safeLog('ai_handoff', conversationId, { reason: decision.handoffReason, aiReply: decision.reply });
    await handOff(adapters, convo, 'ai_handoff', decision.handoffReason ?? 'unspecified', lastCustomerText, details?.(decision));
    return 'handed_off';
  }
  // Worked out BEFORE sending, saved in the same transaction as the sent message (Phase 6).
  const plan = await planOrder(convo, decision, turnTexts, outcome?.ordered);
  const persist: Persist = async (tx, wamid) => {
    await saveOrder(convo, plan, wamid, tx);
    // An order with a detail still missing keeps its quote for the next try.
    const quotes = plan.kind === 'incomplete' ? undefined : outcome?.quotes;
    if (quotes !== undefined) await conversations.setQuotes(convo.id, businessId, quotes, tx);
  };
  const sent = await deliver(
    adapters,
    { convo, text: replyText, replyToWamid, startedAt, lastCustomerText, meta, persist },
    opts,
  );
  if ('outcome' in sent) return sent.outcome;
  await applyAction(adapters, convo, decision, plan, sent.stored, turnTexts, details?.(decision));
  if (session && !isHandoff) await refreshSummary(adapters, conversationId);
  return isHandoff ? 'handed_off' : 'sent';
}
