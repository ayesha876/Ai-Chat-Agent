/**
 * Builds the order across several customer turns.
 *  - The AI's `order` object (any partial fields, any reasonable key names) is the main source.
 *  - Phone, city and quantity are also read directly from the customer's own words, so a
 *    detail the AI forgot to put in `order` is not lost.
 *  - Newer values replace older ones; empty values never erase a known one.
 *  - If the customer never typed a phone number, their WhatsApp number is used.
 * Pure functions: the caller loads/saves the draft.
 */

export const ORDER_FIELDS = ['name', 'phone', 'city', 'address', 'quantity', 'product'] as const;
export type OrderField = (typeof ORDER_FIELDS)[number];

export interface OrderDraft {
  name?: string;
  phone?: string;
  city?: string;
  address?: string;
  quantity?: number;
  product?: string;
  /** As the customer said it; for orders the owner prices. */
  size?: string;
  /** A bulk order the owner already took over. */
  with_owner?: boolean;
  /** "customer" if typed in chat, "whatsapp" if taken from the chat's own number. */
  phone_source?: 'customer' | 'whatsapp';
  /** Filled by the price calculator (printing) or the catalogue prices (wood), never from the AI's `order`. */
  print_type?: string;
  print_size?: string;
  quoted_total?: number;
}

/** Key names the model may use for each field (lowercased, without spaces/_/-). */
const ALIASES: Record<OrderField, string[]> = {
  name: ['name', 'customername', 'fullname', 'naam'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'number', 'cell'],
  city: ['city', 'shehar', 'town'],
  address: ['address', 'fulladdress', 'deliveryaddress', 'shippingaddress', 'pata'],
  quantity: ['quantity', 'qty', 'count', 'pieces', 'units'],
  product: ['product', 'productname', 'item', 'items', 'products'],
};

const MAX_QUANTITY = 1000;
const keyOf = (k: string) => k.toLowerCase().replace(/[\s_-]/g, '');

/** Pakistani mobile -> 923XXXXXXXXX; anything else -> undefined. */
export function normalizePhone(raw: string): string | undefined {
  const digits = raw.replace(/\D/g, '');
  const m = /^(?:0092|92|0)?(3\d{9})$/.exec(digits);
  return m ? `92${m[1]}` : undefined;
}

/**
 * A clear whole number only: 2, "2", "2 bottles". Ambiguous text ("2-3", "2 or 3", "1.5")
 * gives undefined rather than a wrong number (never "2-3" -> 23).
 */
function toQuantity(v: unknown, max = MAX_QUANTITY): number | undefined {
  let n: number | undefined;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const m = /^\s*(\d{1,6})(?:\s+[\p{L}\s]*)?$/u.exec(v);
    n = m ? Number(m[1]) : undefined;
  }
  return n !== undefined && Number.isInteger(n) && n > 0 && n <= max ? n : undefined;
}

function toText(v: unknown): string | undefined {
  if (Array.isArray(v)) return toText(v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', '));
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v).trim();
  return s && !/^(n\/?a|null|none|unknown|-)$/i.test(s) ? s : undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pickFrom = (obj: Record<string, unknown>, f: OrderField) => {
  const byKey = new Map(Object.entries(obj).map(([k, v]) => [keyOf(k), v]));
  return ALIASES[f].map((a) => byKey.get(a)).find((v) => v !== undefined && v !== null);
};

/**
 * The model sometimes nests the product: {"product": {"product": "Aloe Vera Gel", "quantity": 1}}
 * or {"items": [{"name": "Hair Oil", "qty": 2}, ...]}. Returns a readable product text and,
 * when every item has one, the total quantity.
 */
function fromProductValue(v: unknown): { product?: string; quantity?: number } {
  const items = Array.isArray(v) ? v : [v];
  if (!items.some(isRecord)) return { product: toText(v) };
  const parsed = items.map((it) =>
    isRecord(it)
      ? { name: toText(pickFrom(it, 'product') ?? pickFrom(it, 'name')), qty: toQuantity(pickFrom(it, 'quantity')) }
      : { name: toText(it), qty: undefined },
  );
  const named = parsed.filter((p) => p.name);
  const product =
    named.length === 1 ? named[0]?.name : named.map((p) => (p.qty ? `${p.name} x${p.qty}` : p.name)).join(', ') || undefined;
  const total = parsed.every((p) => p.qty) ? parsed.reduce((s, p) => s + (p.qty ?? 0), 0) : undefined;
  return { product, quantity: toQuantity(total) };
}

/** Maps the model's `order` object onto our fields; unknown keys are ignored. */
export function fromModelOrder(order: Record<string, unknown> | undefined): OrderDraft {
  if (!order) return {};
  const pick = (f: OrderField) => pickFrom(order, f);
  const rawPhone = toText(pick('phone'));
  const phone = rawPhone ? normalizePhone(rawPhone) : undefined;
  const nested = fromProductValue(pick('product'));
  return compact({
    name: toText(pick('name')),
    phone,
    phone_source: phone ? 'customer' : undefined,
    city: toText(pick('city')),
    address: toText(pick('address')),
    // A top-level quantity wins; otherwise the one inside the product object(s).
    quantity: toQuantity(pick('quantity')) ?? nested.quantity,
    product: nested.product,
    size: toText(order.size),
  });
}

/** All pieces of the model's `order` together, also when its quantity is only that of one item. 0 = not given. */
export function orderedPieces(order: Record<string, unknown> | undefined): number {
  if (!order) return 0;
  const read = (v: unknown) => toQuantity(v, Number.MAX_SAFE_INTEGER) ?? 0;
  const value = pickFrom(order, 'product');
  const items = (Array.isArray(value) ? value : [value]).filter(isRecord).map((it) => read(pickFrom(it, 'quantity')));
  const inText = [...(fromProductValue(value).product ?? '').matchAll(/\sx(\d{1,6})\b/g)].map((m) => Number(m[1]));
  const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  return Math.max(read(pickFrom(order, 'quantity')), total(items), total(inText));
}

// (?<![\d+]) / (?!\d): never match part of a longer number (CNIC, order id, ...).
const PHONE_RE = /(?<![\d+])(?:\+|00)?(?:92|0)?[\s-]?3\d{2}[\s-]?\d{7}(?!\d)/g;
const QTY_RE = /(?<!\d)(\d{1,3})\s*(?:x\s*)?(?:bottles?|pieces?|pcs|pc|items?|packs?|units?|jars?|tubes?|qty|عدد|بوتل)/giu;
const QTY_PREFIX_RE = /\b(?:qty|quantity)\s*[:=-]?\s*(\d{1,3})\b/gi;
const isQuestion = (t: string) => /[?؟]/u.test(t);

/**
 * Phone / city / quantity found directly in the customer's text. Questions are skipped
 * ("Lahore delivery?" is not an address). The LAST mention wins ("2 bottles... no, 3 bottles").
 */
export function fromCustomerText(texts: readonly string[], cities: readonly string[]): OrderDraft {
  const all = texts.filter((t) => !isQuestion(t)).join('\n');
  const phone = [...all.matchAll(PHONE_RE)].map((m) => normalizePhone(m[0])).filter(Boolean).at(-1);
  const lower = all.toLowerCase();
  const city = cities
    .map((c) => ({ c, i: lower.lastIndexOf(c.toLowerCase()) }))
    .filter(({ c, i }) => i >= 0 && !/[a-z]/i.test(all[i + c.length] ?? '') && !/[a-z]/i.test(all[i - 1] ?? ''))
    .sort((a, b) => b.i - a.i)[0]?.c;
  const qty = [...all.matchAll(QTY_RE), ...all.matchAll(QTY_PREFIX_RE)].sort((a, b) => a.index - b.index).at(-1)?.[1];
  return compact({ phone, phone_source: phone ? 'customer' : undefined, city, quantity: toQuantity(qty) });
}

function compact(d: OrderDraft): OrderDraft {
  return Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined && v !== '')) as OrderDraft;
}

/** Newer non-empty values win. Returns a new object; inputs are not changed. */
export function mergeDrafts(...drafts: readonly (OrderDraft | null | undefined)[]): OrderDraft {
  return drafts.reduce<OrderDraft>((acc, d) => ({ ...acc, ...compact(d ?? {}) }), {});
}

/** Fills the phone from the WhatsApp number when the customer never typed one. */
export function withPhoneFallback(draft: OrderDraft, waId: string): OrderDraft {
  if (draft.phone) return draft;
  const phone = normalizePhone(waId) ?? waId;
  return { ...draft, phone, phone_source: 'whatsapp' };
}

export function missingFields(draft: OrderDraft, required: readonly OrderField[]): OrderField[] {
  return required.filter((f) => draft[f] === undefined);
}

export const isEmptyDraft = (d: OrderDraft) => ORDER_FIELDS.every((f) => d[f] === undefined);
