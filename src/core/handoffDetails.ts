/** The order part of a handoff alert: what the customer wants, what the calculator knows, and why it stopped. */
import type { Pricing } from '../pricing/config.js';
import { type Quote, quoteInputSchema, quotePrice } from '../pricing/engine.js';
import type { QuoteCall } from '../pricing/tool.js';
import type { OrderDraft } from './orderExtraction.js';

export interface OrderFacts {
  pricing: Pricing;
  /** The calculator's last answer in this turn. */
  call?: QuoteCall;
  /** Input of the last quote of an earlier turn, used when there is no `call`. */
  saved?: unknown;
  order: OrderDraft | null;
  /** Number of pieces the customer asked for now, if it was read from the message. */
  pieces?: number;
}

function priceText(quote: Quote): string | undefined {
  if (quote.status === 'ok') return quote.breakdown_text;
  if (quote.status !== 'needs_owner' || !quote.printing_only) return undefined;
  return `printing only: Rs ${quote.printing_only.per_piece} per piece, Rs ${quote.printing_only.order_total} total`;
}

function orderText({ pricing, order, pieces }: OrderFacts, input: unknown): string {
  const parsed = quoteInputSchema.safeParse(input);
  const i = parsed.success ? parsed.data : undefined;
  const quantity = pieces ?? i?.qty ?? order?.quantity;
  return [
    (i && pricing.products[i.product]?.name) ?? order?.product,
    i?.print_type,
    i?.width && i.height ? [`${i.width}x${i.height}`, i.unit].filter(Boolean).join(' ') : undefined,
    i?.sides === 2 ? '2 sides' : undefined,
    quantity ? `${quantity} pieces` : undefined,
  ]
    .filter(Boolean)
    .join(' | ');
}

/** One or more lines for the owner; undefined when nothing is known yet. */
export function describeOrder(facts: OrderFacts): string | undefined {
  const { call, saved, pricing } = facts;
  const input = call?.input ?? saved;
  const quote = call ? (call.calculated ?? call.quote) : saved === undefined ? undefined : quotePrice(saved, pricing);
  const order = orderText(facts, input);
  const price = quote && priceText(quote);
  const lines = [
    order && `Order: ${order}`,
    price && `${call ? 'Calculator' : 'Last quote'}: ${price}`,
    call?.quote.status === 'needs_owner' && `Code: ${call.quote.reason_code}`,
  ].filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
