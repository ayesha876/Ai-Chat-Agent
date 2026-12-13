/**
 * When an order counts as complete, the same for every business: the customer said yes to the full
 * order, and one yes makes one order. Pure functions.
 */
import type { AgentDecision } from './agentOutput.js';
import { type OrderDraft, fromModelOrder } from './orderExtraction.js';

/** A message of only these words confirms the order as it is; anything else may change it. */
const CONFIRMING_WORDS = new Set(
  (
    'yes yeah yep ok okay confirm confirmed it the order please pls done sure fine good correct right thanks thank you ' +
    'yess yup ya oder sab sb hy hn hnn hnji hanji haanji jii kardo kardein kardain ' +
    'ji jee g haan han haa theek thik hai sahi kar kr karo karein dein den do dain krdo krdein bilkul acha accha shukriya bhai final ' +
    'جی ہاں ٹھیک ہے کر دیں کنفرم آرڈر بالکل شکریہ صحیح'
  ).split(' '),
);
export const onlyConfirms = (text: string): boolean => (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).every((w) => CONFIRMING_WORDS.has(w));

export interface ConfirmTurn {
  /** The customer's messages of this turn. */
  texts: readonly string[];
  /** The unfinished order as it was before this turn. */
  saved: OrderDraft | null;
  /** Every order detail was already known before this turn. */
  detailsKnown: boolean;
  /** An order of this chat was completed within the time an unfinished one is kept. */
  hasRecentOrder: boolean;
}

export interface OrderCheck {
  /** "ok" or "hn" after the order was noted, with no other order in progress. */
  isRepeat: boolean;
  /** Why the order may not be completed now; null = it may. */
  problem(decision: AgentDecision): string | null;
  /** The decision to act on: a repeated yes is only a reply. */
  settle(decision: AgentDecision): AgentDecision;
}

const NOT_CONFIRMED =
  'the customer has not confirmed yet: ask for a missing detail, or repeat the full order with its total and ask them to confirm, and use action "reply"';

export function orderCheck({ texts, saved, detailsKnown, hasRecentOrder }: ConfirmTurn): OrderCheck {
  const isYes = onlyConfirms(texts.join('\n'));
  const isRepeat = isYes && saved === null && hasRecentOrder;
  return {
    isRepeat,
    problem(decision) {
      if (decision.action !== 'order_complete' || isYes) return null;
      const quantity = fromModelOrder(decision.order).quantity;
      const isChanged = quantity !== undefined && quantity !== saved?.quantity;
      return detailsKnown && !isChanged ? null : NOT_CONFIRMED;
    },
    settle: (decision) => (isRepeat && decision.action === 'order_complete' ? { reply: decision.reply, action: 'reply' } : decision),
  };
}
