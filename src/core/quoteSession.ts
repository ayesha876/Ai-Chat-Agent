/**
 * One customer turn of a business with a price calculator: which prices the AI may state, what the
 * calculator's answer means for the chat, and which details an order gets.
 *  - Only the inputs of earlier quotes are stored. They are calculated again when needed, so a
 *    stored price can never be wrong or out of date.
 *  - Once the calculator was used in a turn, earlier quotes no longer count.
 */
import type { LlmTool } from '../adapters/llm/types.js';
import type { Pricing } from '../pricing/config.js';
import { type Quote, type QuoteOk, quoteInputSchema } from '../pricing/engine.js';
import { checkReplyPrices } from '../pricing/guard.js';
import { type QuoteCall, type QuoteTool, createQuoteTool, quoteWithinLimit } from '../pricing/tool.js';
import type { AgentDecision } from './agentOutput.js';
import { type OrderDraft, fromModelOrder } from './orderExtraction.js';

const MAX_SAVED_QUOTES = 3;
/** A handoff never mentions who takes over. */
const MENTIONS_OWNER_RE = /\b(?:owner|malik|maalik|boss|manager|agent|team|staff|transfer)\b|مالک|ٹیم/iu;

/** "Let me check": the customer would wait for a second message that never comes. */
const PROMISES_TO_CHECK_RE =
  /\b(?:ek|aik|one|1)\s+(?:sec|second|min|minute|moment)\b|\blet me check\b|\bcheck\s+(?:kar|kr)\s+(?:ke|k|raha|rahi|rha|rhi)\b|ایک\s+(?:منٹ|سیکنڈ)|چیک\s+کر\s+(?:کے|رہا|رہی)/iu;

type OkCall = QuoteCall & { quote: QuoteOk };
const isOk = (c: QuoteCall): c is OkCall => c.quote.status === 'ok';

export interface TurnOutcome {
  decision: AgentDecision;
  /** A handoff that may be sent in the AI's own words instead of the fixed holding reply. */
  ownWords: boolean;
  /** Quote inputs to store; null = forget them (ordered, or about something else now); undefined = no change. */
  quotes?: unknown[] | null;
  /** Order details that come from the calculator, never from the AI. */
  ordered?: OrderDraft;
}

export interface AttemptGuard {
  tool: LlmTool;
  /** What is wrong with this draft; empty = it may be used. */
  check(decision: AgentDecision): string[];
}

export interface QuoteSession {
  newAttempt(): AttemptGuard;
  /** Call once, with the decision of the last attempt. */
  outcome(decision: AgentDecision): TurnOutcome;
  calls(): readonly QuoteCall[];
}

const recalculate = (saved: readonly unknown[], pricing: Pricing, bulkMinQty = Infinity): OkCall[] =>
  saved.map((input) => quoteWithinLimit(input, pricing, bulkMinQty)).filter(isOk);

/** The same quote twice counts once. */
function distinct(calls: readonly OkCall[]): OkCall[] {
  return [...new Map(calls.map((c) => [JSON.stringify(quoteInputSchema.parse(c.input)), c])).values()];
}

function orderedDetails({ input, quote }: OkCall): OrderDraft {
  const { print_type, width, height, unit } = quoteInputSchema.parse(input);
  return {
    quantity: quote.qty,
    quoted_total: quote.order_total,
    ...(print_type && { print_type }),
    ...(width && height && { print_size: [`${width}x${height}`, unit].filter(Boolean).join(' ') }),
  };
}

function orderProblem(decision: AgentDecision, active: readonly OkCall[]): string | null {
  const quantity = fromModelOrder(decision.order).quantity;
  const [only, ...others] = distinct(active);
  if (!only || others.length > 0) return 'call quote_price once, for exactly the confirmed order, before order_complete';
  if (quantity !== undefined && quantity !== only.quote.qty) {
    return `the order is for ${quantity} pieces but the quote is for ${only.quote.qty}: call quote_price again`;
  }
  return null;
}

export interface CustomerTurn {
  /** Every order detail was already known before this turn, so the customer can be confirming now. */
  detailsKnown: boolean;
  customerText: string;
  /** This many pieces or more go to the owner, without a price. */
  bulkMinQty?: number;
}

/** A message of only these words confirms the order as it is; anything else may change it. */
const CONFIRMING_WORDS = new Set(
  (
    'yes yeah yep ok okay confirm confirmed it the order please pls done sure fine good correct right thanks thank you ' +
    'yess yup ya oder sab sb hy hn hnn hnji hanji haanji jii kardo kardein kardain ' +
    'ji jee g haan han haa theek thik hai sahi kar kr karo karein dein den do dain krdo krdein bilkul acha accha shukriya bhai final ' +
    'جی ہاں ٹھیک ہے کر دیں کنفرم آرڈر بالکل شکریہ صحیح'
  ).split(' '),
);
const onlyConfirms = (text: string): boolean => (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).every((w) => CONFIRMING_WORDS.has(w));

const claimsPrice = (order: AgentDecision['order']): string[] => checkReplyPrices(fromModelOrder(order).product ?? '', [], '');

/** The order details are saved from every reply, so a product text with a price in it is left out. */
function withoutClaimedPrice(decision: AgentDecision): AgentDecision {
  if (claimsPrice(decision.order).length === 0) return decision;
  const { product: _claimed, ...order } = fromModelOrder(decision.order);
  return { ...decision, order: { ...order } };
}

export function createQuoteSession(
  pricing: Pricing,
  knowledge: string,
  saved: readonly unknown[],
  { detailsKnown, customerText, bulkMinQty = Infinity }: CustomerTurn,
): QuoteSession {
  const earlier = recalculate(saved, pricing, bulkMinQty);
  let tool: QuoteTool = createQuoteTool(pricing, bulkMinQty);
  const tooMany = (d: AgentDecision) => (fromModelOrder(d.order).quantity ?? 0) >= bulkMinQty;
  const usedNow = () => tool.calls().length > 0;
  const active = (): OkCall[] => (usedNow() ? tool.calls().filter(isOk) : earlier);
  const allowed = (): Quote[] => (usedNow() ? tool.calls().map((c) => c.quote) : earlier.map((c) => c.quote));
  const lastQuote = () => tool.calls().at(-1)?.quote;
  const statesPrice = (reply: string) => checkReplyPrices(reply, [], knowledge).length > 0;

  const isOnlyAPromise = (reply: string) => PROMISES_TO_CHECK_RE.test(reply) && !/[?؟]/u.test(reply) && !statesPrice(reply);

  function check(decision: AgentDecision): string[] {
    // Handoffs are checked in outcome(): their fixed holding reply needs no second attempt.
    if (decision.action === 'handoff' || lastQuote()?.status === 'needs_owner' || tooMany(decision)) return [];
    if (decision.action === 'order_complete' && !detailsKnown) {
      return ['the customer has not confirmed yet: repeat the full order with its total, ask them to confirm, and use action "reply"'];
    }
    if (decision.action === 'order_complete' && !usedNow() && !onlyConfirms(customerText)) {
      return ['the last message may change the order: call quote_price again with the final details'];
    }
    if (isOnlyAPromise(decision.reply)) {
      return ['do not promise to check, no second message follows: call quote_price now and give the price, ask for the missing detail, or hand off'];
    }
    const problems = checkReplyPrices(decision.reply, allowed(), knowledge);
    const mustMatch = decision.action === 'order_complete' || (!usedNow() && fromModelOrder(decision.order).quantity !== undefined);
    const order = mustMatch && (decision.action === 'order_complete' || statesPrice(decision.reply)) ? orderProblem(decision, active()) : null;
    const claimed =
      decision.action === 'order_complete' ? claimsPrice(decision.order).map((p) => `order.product must not contain a price: ${p}`) : [];
    return [...problems, ...claimed, ...(order ? [order] : [])];
  }

  function mayUseOwnWords(reply: string): boolean {
    const quote = lastQuote();
    if (quote?.status !== 'needs_owner' || !quote.printing_only) return false;
    const isHoldingReply = !/[?؟]/u.test(reply) && !MENTIONS_OWNER_RE.test(reply);
    return isHoldingReply && statesPrice(reply) && checkReplyPrices(reply, allowed(), knowledge).length === 0;
  }

  return {
    newAttempt() {
      tool = createQuoteTool(pricing, bulkMinQty);
      const current = tool;
      return { tool: { definition: current.definition, run: current.run }, check };
    },
    calls: () => tool.calls(),
    outcome(used) {
      const decision = withoutClaimedPrice(used);
      const quote = lastQuote();
      if (quote?.status === 'needs_owner') {
        const handoffReason = [decision.handoffReason, quote.reason_text].filter(Boolean).join(': ');
        return { decision: { ...decision, action: 'handoff', handoffReason }, ownWords: mayUseOwnWords(decision.reply), quotes: null };
      }
      if (tooMany(decision)) {
        const handoffReason = [decision.handoffReason, `${bulkMinQty} pieces or more.`].filter(Boolean).join(': ');
        return { decision: { ...decision, action: 'handoff', handoffReason }, ownWords: false, quotes: null };
      }
      const [only] = active();
      if (decision.action === 'order_complete' && only) {
        return { decision, ownWords: false, quotes: null, ordered: orderedDetails(only) };
      }
      const fresh = distinct(tool.calls().filter(isOk)).slice(-MAX_SAVED_QUOTES);
      // The calculator was used without a price: the customer has moved on from the earlier quote.
      const quotes = fresh.length > 0 ? fresh.map((c) => c.input) : null;
      return { decision, ownWords: false, ...(usedNow() && { quotes }) };
    },
  };
}

export interface ChatMemory {
  order: object | null;
  saved: readonly unknown[];
  pricing: Pricing;
  summary: string | null;
}

/** Everything known about the chat beyond its last messages, as one compact line. */
export function chatNotes({ order, saved, pricing, summary }: ChatMemory): string | undefined {
  const quotes = recalculate(saved, pricing).map(({ input, quote }) => ({
    ...quoteInputSchema.parse(input),
    per_piece: quote.per_piece,
    order_total: quote.order_total,
  }));
  const notes = { ...(order && { order }), ...(quotes.length > 0 && { quotes }), ...(summary && { summary }) };
  return Object.keys(notes).length > 0 ? JSON.stringify(notes) : undefined;
}
