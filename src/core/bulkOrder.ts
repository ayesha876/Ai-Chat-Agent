/**
 * Orders of bulk_min_qty pieces or more (businesses/<id>/rules.yaml): the bot collects the details
 * without giving a price, then the owner takes over. Pure functions; core/reply.ts acts on them.
 */
import { checkReplyPrices } from '../pricing/guard.js';
import type { AgentDecision } from './agentOutput.js';
import { oneLine } from './alertText.js';
import { TOO_MANY_PIECES } from './businessHandoff.js';
import { type OrderDraft, fromCustomerText, fromModelOrder, mergeDrafts, orderedPieces } from './orderExtraction.js';
import { piecesIn } from './pieces.js';

const DETAILS = ['product', 'size', 'quantity', 'name', 'city'] as const;

export interface BulkTurn {
  /** The customer's messages of this turn. */
  texts: readonly string[];
  saved: OrderDraft | null;
  minQty: number;
  cities: readonly string[];
}

/** "aur 10 shirts bhi": more items on top of the saved order, not a new number for it. */
const ADDS_RE = /^\s*(?:aur|and|plus|also|\+)(?!\p{L})|(?<!\p{L})bhi(?!\p{L})|اور|بھی/iu;

/** Pieces in the order as far as plain code can tell, before the AI reads the messages. */
export function piecesBefore({ texts, saved }: BulkTurn): number {
  const now = piecesIn(texts);
  const old = saved?.with_owner ? 0 : (saved?.quantity ?? 0);
  return now > 0 && texts.some((t) => ADDS_RE.test(t)) ? old + now : Math.max(now, old);
}

/** The same, with what the AI understood. `quoted` = pieces it asked the calculator about. */
export function piecesAfter(turn: BulkTurn, decision: AgentDecision, quoted = 0): number {
  const before = piecesBefore(turn);
  const understood = Math.max(orderedPieces(decision.order), quoted);
  if (turn.saved?.with_owner) {
    // The owner gave the chat back: the old order may be repeated, but not priced or closed by the bot.
    const old = turn.saved.quantity ?? 0;
    if (decision.action === 'order_complete' && understood === 0) return Math.max(before, old);
    if (decision.action === 'reply' && understood === old && checkReplyPrices(decision.reply, [], '').length === 0) return before;
  }
  // A smaller order counts only when the customer wrote that number: "nahi, 10 hi chahiye".
  const wroteIt = new RegExp(String.raw`(?<!\d)${understood}(?!\d)`).test(turn.texts.join('\n'));
  const isSmallerNow = understood > 0 && understood < turn.minQty && piecesIn(turn.texts) < turn.minQty && wroteIt;
  return isSmallerNow ? understood : Math.max(before, understood);
}

const missingDetails = (order: OrderDraft) => DETAILS.filter((f) => order[f] === undefined);

/** What the AI is told for a turn of a bulk order. */
export function bulkInstruction({ saved }: BulkTurn, pieces: number): string {
  const missing = missingDetails({ ...saved, quantity: pieces });
  return [
    `This order is for ${pieces} pieces in total. Do not state any price or total and do not say that you will check.`,
    `Ask one short question for the first detail that is still missing (not known before this turn: ${missing.join(', ') || 'none'}; skip size if the product has no sizes).`,
    'Put all details in "order": product, size, quantity (all items together), name, city. When nothing is missing, use action "handoff".',
  ].join(' ');
}

export interface BulkResult {
  decision: AgentDecision;
  order: OrderDraft;
}

/** Keeps asking only while it helps: a question without a price, and the customer gives new details. */
export function collectBulk(turn: BulkTurn, pieces: number, decision: AgentDecision): BulkResult {
  // An order that was already with the owner is finished: this one starts with the same customer.
  const { with_owner: wasWithOwner, ...known }: OrderDraft = turn.saved ?? {};
  const typed = fromCustomerText(turn.texts, turn.cities);
  const order = { ...mergeDrafts(typed, known, fromModelOrder(decision.order)), quantity: pieces };
  const isNew = wasWithOwner || (known.quantity ?? 0) < turn.minQty || missingDetails(order).length < missingDetails(known).length;
  const isQuestion = /[?؟]/u.test(decision.reply) && checkReplyPrices(decision.reply, [], '').length === 0;
  const keepAsking = decision.action === 'reply' && isQuestion && isNew && missingDetails(order).length > 0;
  if (keepAsking) return { decision, order };
  return { decision: { ...decision, action: 'handoff', handoffReason: `${turn.minQty} pieces or more: ${pieces}` }, order: { ...order, with_owner: true } };
}

/** The order part of the owner's alert. */
export function describeBulk(order: OrderDraft): string {
  const parts = [order.product, order.size, `${order.quantity} pieces`, order.name, order.city, order.address];
  const missing = missingDetails(order);
  return [
    `Order so far: ${parts.map((p) => oneLine([p])).filter(Boolean).join(' | ')}`,
    ...(missing.length > 0 ? [`Not known: ${missing.join(', ')}`] : []),
    `Code: ${TOO_MANY_PIECES}`,
  ].join('\n');
}
