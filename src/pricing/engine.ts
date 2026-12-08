/**
 * The only place where printing prices are calculated. Pure: same input and pricing.yaml, same
 * answer. It never throws on bad input and never guesses: whatever the owner has not priced is
 * `needs_owner`. The "over 20 pieces" handoff is a separate rule, outside this engine.
 */
import { z } from 'zod';
import type { AreaProduct, FixedProduct, PrintRate, PrintedProduct, Pricing, Product } from './config.js';

/** Size limits per item (approved in P0): larger prints go to the owner, as one huge item is still 1 piece. */
const MAX_PRINT_SIDE_IN = 24;
const MAX_FLEX_SQ_FT = 100;
/** The fixed-price shield, shorter side first. Its unit is not confirmed yet. */
const SHIELD_SIZE = [2, 4] as const;

/** What customers call a printing type, where pricing.yaml uses another key or lists no such method. */
const PRINT_WORDS: Readonly<Record<string, readonly string[]>> = {
  mug_sublimation: ['sublimation'],
  pen_print: ['laser', 'uv'],
};
const PRINT_LABELS: Readonly<Record<string, string>> = {
  dtf: 'DTF printing',
  uv: 'UV printing',
  mug_sublimation: 'sublimation printing',
  bottle_print: 'printing',
  pen_print: 'laser printing',
};

/** Accepted sizes and quantities (plan, part C4). Smaller sizes would round to Rs 0. */
const MIN_SIDE = 0.5;
const MAX_SIDE = { in: 200, ft: 100 } as const;
const MAX_QTY = 100_000;

const dimension = z.number().min(MIN_SIDE).max(MAX_SIDE.in);
const inputFields = z.strictObject({
  product: z.string().min(1).max(50),
  /** "UV Laser" and "uv-laser" both mean uv_laser. */
  print_type: z
    .string()
    .max(50)
    .transform((t) => t.trim().toLowerCase().replace(/[\s-]+/g, '_'))
    .pipe(z.string().min(1))
    .optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  unit: z.enum(['in', 'ft']).optional(),
  sides: z.union([z.literal(1), z.literal(2)]).optional(),
  qty: z.number().int().positive().max(MAX_QTY).optional(),
});
export const quoteInputSchema = inputFields.superRefine((input, ctx) => {
  if (input.unit !== 'ft') return;
  for (const side of ['width', 'height'] as const) {
    if ((input[side] ?? 0) > MAX_SIDE.ft) ctx.addIssue({ code: 'custom', path: [side], message: `above ${MAX_SIDE.ft} ft` });
  }
});
type Input = z.infer<typeof quoteInputSchema>;

export type MissingField = 'print_type' | 'width' | 'height' | 'unit' | 'qty';
export type OwnerReason =
  | 'above_slab'
  | 'double_side'
  | 'size_too_large'
  | 'custom_size'
  | 'size_unit_unconfirmed'
  | 'price_unconfirmed'
  /** Set by the limit in pricing/tool.ts, never by this engine. */
  | 'too_many_pieces';
export type RejectReason = 'invalid_input' | 'unknown_product' | 'print_type_not_available' | 'wrong_unit';

export interface QuoteOk {
  status: 'ok';
  per_piece: { plain: number; printing: number; total: number };
  qty: number;
  order_total: number;
  breakdown_text: string;
  /** The price is for printing alone; the product itself is not included. */
  printing_only?: true;
  /** The price is for the plain product; printing would cost extra. */
  without_printing?: true;
}
export interface QuoteNeedsInput {
  status: 'needs_input';
  missing: MissingField[];
}
export interface QuoteNeedsOwner {
  status: 'needs_owner';
  reason_code: OwnerReason;
  reason_text: string;
  /** May be told to the customer as printing only, never as the price of the product. */
  printing_only?: { per_piece: number; order_total: number };
}
export interface QuoteRejected {
  status: 'rejected';
  reason_code: RejectReason;
  reason_text: string;
}
export type Quote = QuoteOk | QuoteNeedsInput | QuoteNeedsOwner | QuoteRejected;

const owner = (reason_code: OwnerReason, reason_text: string): QuoteNeedsOwner => ({ status: 'needs_owner', reason_code, reason_text });
const rejected = (reason_code: RejectReason, reason_text: string): QuoteRejected => ({ status: 'rejected', reason_code, reason_text });

/** Whole rupees. The first step removes binary noise such as 1.005 * 100 = 100.49999999999999. */
const toRupees = (amount: number): number => Math.round(Number(amount.toFixed(6)));

function missingFields(input: Input, fields: readonly MissingField[]): QuoteNeedsInput | null {
  const missing = fields.filter((f) => input[f] === undefined);
  return missing.length > 0 ? { status: 'needs_input', missing } : null;
}

const ordered = (qty: number, total: number): string => `${qty} ${qty === 1 ? 'piece' : 'pieces'}: Rs ${total}.`;

/** The key in print_rates for what the customer asked, or null if this product does not offer it. */
function findPrint(product: PrintedProduct, asked: string, pricing: Pricing): string | null {
  const matches = (key: string) =>
    key === asked || pricing.print_rates[key]?.methods?.includes(asked) || PRINT_WORDS[key]?.includes(asked);
  return product.print.find(matches) ?? null;
}

/** Printing for one piece, or the reason it cannot be calculated. */
function printingPrice(rate: PrintRate, input: Input): number | Quote {
  if (rate.per === 'sq_in' && input.unit === 'ft') return rejected('wrong_unit', 'This print is measured in inches. Ask for the size in inches.');
  if (Math.max(input.width ?? 0, input.height ?? 0) > MAX_PRINT_SIDE_IN) {
    return owner('size_too_large', `A print side is above ${MAX_PRINT_SIDE_IN} inches.`);
  }
  if (rate.per === 'piece') return rate.rate;
  const missing = missingFields(input, ['width', 'height', 'unit', 'qty']);
  if (missing) return missing;
  return toRupees((input.width ?? 0) * (input.height ?? 0) * rate.rate);
}

function quotePlain(product: PrintedProduct, input: Input): Quote {
  if (product.plain === 'to_confirm') return owner('price_unconfirmed', `The price of "${product.name}" is not confirmed.`);
  if (input.qty === undefined) return { status: 'needs_input', missing: ['qty'] };
  const order_total = product.plain * input.qty;
  return {
    status: 'ok',
    per_piece: { plain: product.plain, printing: 0, total: product.plain },
    qty: input.qty,
    order_total,
    breakdown_text: `${product.name} Rs ${product.plain} per piece, plain, without printing. ${ordered(input.qty, order_total)}`,
    without_printing: true,
  };
}

function quotePrinted(product: PrintedProduct, input: Input, pricing: Pricing): Quote {
  const hasSize = input.width !== undefined || input.height !== undefined;
  let key: string | undefined;
  if (input.print_type !== undefined) {
    const found = findPrint(product, input.print_type, pricing);
    if (!found) return rejected('print_type_not_available', `"${product.name}" is not printed with ${input.print_type}.`);
    key = found;
  } else if (hasSize || product.plain === 0) {
    // Printing is wanted, but the type was not said: only clear when there is just one.
    if (product.print.length > 1) return { status: 'needs_input', missing: ['print_type'] };
    key = product.print[0];
  }
  const rate = key === undefined ? undefined : pricing.print_rates[key];
  if (key === undefined || !rate) return quotePlain(product, input);

  const printing = printingPrice(rate, input);
  if (product.plain === 'to_confirm') {
    const noTotal = owner('price_unconfirmed', `The price of "${product.name}" is not confirmed, only its printing.`);
    if (typeof printing === 'number' && input.qty !== undefined) {
      return { ...noTotal, printing_only: { per_piece: printing, order_total: printing * input.qty } };
    }
    return typeof printing !== 'number' && printing.status !== 'needs_input' ? printing : noTotal;
  }
  if (typeof printing !== 'number') return printing;
  if (input.qty === undefined) return { status: 'needs_input', missing: ['qty'] };

  const total = product.plain + printing;
  const order_total = total * input.qty;
  const size = rate.per === 'sq_in' ? ` ${input.width}x${input.height} in` : '';
  const print = `${PRINT_LABELS[key] ?? `${key} printing`}${size}`;
  const each =
    product.plain === 0 ? `${product.name}, ${print}: Rs ${total} per piece.` : `${product.name} Rs ${product.plain} + ${print} Rs ${printing} = Rs ${total} per piece.`;
  return {
    status: 'ok',
    per_piece: { plain: product.plain, printing, total },
    qty: input.qty,
    order_total,
    breakdown_text: `${each} ${ordered(input.qty, order_total)}`,
    ...(product.printing_only && { printing_only: true as const }),
  };
}

/** Products whose one price already includes the printing. */
function quoteIncluded(name: string, size: string, total: number, qty: number): QuoteOk {
  const order_total = total * qty;
  return {
    status: 'ok',
    per_piece: { plain: total, printing: 0, total },
    qty,
    order_total,
    breakdown_text: `${name}${size}: Rs ${total} per piece, printing included. ${ordered(qty, order_total)}`,
  };
}

function quoteArea(product: AreaProduct, input: Input): Quote {
  if (input.print_type !== undefined) {
    return rejected('print_type_not_available', `"${product.name}" has no printing types: its price includes printing.`);
  }
  if (input.unit === 'in') return rejected('wrong_unit', 'Flex is measured in feet. Ask for the size in feet.');
  const { width, height, qty } = input;
  if (width === undefined || height === undefined || input.unit === undefined || qty === undefined) {
    return { status: 'needs_input', missing: missingFields(input, ['width', 'height', 'unit', 'qty'])?.missing ?? [] };
  }
  const area = width * height;
  if (area > MAX_FLEX_SQ_FT) return owner('size_too_large', `The flex is above ${MAX_FLEX_SQ_FT} sq ft.`);
  return quoteIncluded(product.name, ` ${width}x${height} ft`, toRupees(area * product.rate), qty);
}

function quoteFixed(product: FixedProduct, input: Input): Quote {
  if (input.print_type !== undefined && input.print_type !== 'uv') {
    return rejected('print_type_not_available', `"${product.name}" is only made with UV printing.`);
  }
  const { width, height, unit, qty } = input;
  if (width !== undefined || height !== undefined) {
    const [short, long] = [width ?? 0, height ?? 0].sort((a, b) => a - b);
    if (short !== SHIELD_SIZE[0] || long !== SHIELD_SIZE[1]) return owner('custom_size', 'Other shield sizes are priced by the owner.');
  }
  if (unit !== undefined && unit !== product.size_unit) {
    return product.size_unit === 'to_confirm'
      ? owner('size_unit_unconfirmed', 'It is not confirmed whether the 2x4 shield is in inches or feet.')
      : owner('custom_size', 'Other shield sizes are priced by the owner.');
  }
  if (qty === undefined) return { status: 'needs_input', missing: ['qty'] };
  return quoteIncluded(product.name, '', product.price_with_uv_print, qty);
}

export function quotePrice(raw: unknown, pricing: Pricing): Quote {
  const parsed = quoteInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'input'))].join(', ');
    return rejected('invalid_input', `Invalid or unknown value: ${fields}.`);
  }
  const input = parsed.data;
  const product: Product | undefined = Object.hasOwn(pricing.products, input.product) ? pricing.products[input.product] : undefined;
  if (!product) return rejected('unknown_product', 'This product is not in the price list.');

  if (input.sides === 2) return owner('double_side', 'Printing on both sides is priced by the owner.');
  const maxQty = product.slab_max ?? pricing.unknown_slab_max_qty;
  if (input.qty !== undefined && input.qty > maxQty) {
    return owner('above_slab', `The price is only known up to ${maxQty} pieces.`);
  }
  if ('rate' in product) return quoteArea(product, input);
  if ('price_with_uv_print' in product) return quoteFixed(product, input);
  return quotePrinted(product, input, pricing);
}
