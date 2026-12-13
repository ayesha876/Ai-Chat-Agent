/**
 * quote_price: the only tool the printing AI has. The AI fills in what the customer wants; the
 * engine answers. The definition contains names, never prices, and is the same on every call so
 * the prompt cache stays valid.
 */
import type { Pricing, Product } from './config.js';
import { type Quote, quoteInputSchema, quotePrice } from './engine.js';

/** Words for print_type; the engine decides which product accepts which. */
const PRINT_TYPES = ['dtf', 'sublimation', 'uv', 'laser', 'metal_laser', 'uv_laser'] as const;

const DESCRIPTION = [
  'Calculates the exact price of a printing order. This is the only source of prices.',
  'Call it as soon as the product is known and the customer asks for a price or gives the order details, and again whenever a detail changes.',
  'Only fill in what the customer actually said. Leave a field out if it is unknown: the result says what to ask next.',
  'Leave print_type out only if the customer wants the plain product without printing.',
].join(' ');

export interface QuoteToolDefinition {
  name: 'quote_price';
  description: string;
  strict: true;
  input_schema: {
    type: 'object';
    properties: {
      product: { type: 'string'; enum: string[]; description: string };
      print_type: { type: 'string'; enum: string[]; description: string };
      width: { type: 'number'; description: string };
      height: { type: 'number'; description: string };
      unit: { type: 'string'; enum: string[]; description: string };
      sides: { type: 'integer'; enum: number[]; description: string };
      qty: { type: 'integer'; description: string };
    };
    required: string[];
    additionalProperties: false;
  };
}

export interface QuoteCall {
  input: unknown;
  /** What the AI was told. */
  quote: Quote;
  /** The engine's own answer when the piece limit hid it from the AI: for the owner only. */
  calculated?: Quote;
}

export interface QuoteTool {
  definition: QuoteToolDefinition;
  /** Runs one call of the model and returns the result as JSON text for it. */
  run(input: unknown): string;
  /** Every call so far, oldest first. */
  calls(): readonly QuoteCall[];
}

/** One price per piece whatever the size, so asking for a size would only delay the customer. */
function needsNoSize(product: Product, pricing: Pricing): boolean {
  if ('price_with_uv_print' in product) return true;
  if ('rate' in product) return false;
  return product.print.every((key) => pricing.print_rates[key]?.per === 'piece');
}

function buildDefinition(pricing: Pricing): QuoteToolDefinition {
  const products = Object.entries(pricing.products);
  const noSize = products.filter(([, p]) => needsNoSize(p, pricing)).map(([id]) => id);
  const names = products.map(([id, p]) => `${id} = ${p.name}`).join('; ');
  return {
    name: 'quote_price',
    description: `${DESCRIPTION} The price does not depend on the print size, so never ask for a size for: ${noSize.join(', ')}.`,
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        product: { type: 'string', enum: products.map(([id]) => id), description: names },
        print_type: { type: 'string', enum: [...PRINT_TYPES], description: 'Printing type the customer chose.' },
        width: { type: 'number', description: 'Width of the print (flex: of the flex), as the customer gave it. Never convert units.' },
        height: { type: 'number', description: 'Height of the print (flex: of the flex), as the customer gave it. Never convert units.' },
        unit: { type: 'string', enum: ['in', 'ft'], description: 'Unit the customer said: inches or feet. Leave out if they did not say it.' },
        sides: { type: 'integer', enum: [1, 2], description: '2 if the customer wants both sides or front and back printed.' },
        qty: { type: 'integer', description: 'Number of pieces.' },
      },
      required: ['product'],
      additionalProperties: false,
    },
  };
}

/** Some models send null for a field they leave out. */
function withoutNulls(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
}

/** The engine's answer, unless the order has so many pieces that the owner gives the price. */
export function quoteWithinLimit(input: unknown, pricing: Pricing, bulkMinQty: number): QuoteCall {
  const quote = quotePrice(input, pricing);
  const parsed = quoteInputSchema.safeParse(input);
  if (quote.status === 'rejected' || !parsed.success || (parsed.data.qty ?? 0) < bulkMinQty) return { input, quote };
  const limited: Quote = { status: 'needs_owner', reason_code: 'too_many_pieces', reason_text: `${bulkMinQty} pieces or more.` };
  return { input, quote: limited, calculated: quote };
}

/** Create one per customer turn: it collects that turn's quotes. */
export function createQuoteTool(pricing: Pricing, bulkMinQty = Infinity): QuoteTool {
  let calls: readonly QuoteCall[] = [];
  return {
    definition: buildDefinition(pricing),
    run(raw) {
      const call = quoteWithinLimit(withoutNulls(raw), pricing, bulkMinQty);
      calls = [...calls, call];
      return JSON.stringify(call.quote);
    },
    calls: () => calls,
  };
}
