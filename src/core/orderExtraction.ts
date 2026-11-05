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
  /** "customer" if typed in chat, "whatsapp" if taken from the chat's own number. */
  phone_source?: 'customer' | 'whatsapp';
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
function toQuantity(v: unknown): number | undefined {
  let n: number | undefined;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const m = /^\s*(\d{1,4})(?:\s+[\p{L}\s]*)?$/u.exec(v);
    n = m ? Number(m[1]) : undefined;
  }
  return n !== undefined && Number.isInteger(n) && n > 0 && n <= MAX_QUANTITY ? n : undefined;
}

function toText(v: unknown): string | undefined {
  if (Array.isArray(v)) return toText(v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', '));
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v).trim();
  return s && !/^(n\/?a|null|none|unknown|-)$/i.test(s) ? s : undefined;
}

/** Maps the model's `order` object onto our fields; unknown keys are ignored. */
export function fromModelOrder(order: Record<string, unknown> | undefined): OrderDraft {
  if (!order) return {};
  const byKey = new Map(Object.entries(order).map(([k, v]) => [keyOf(k), v]));
  const pick = (f: OrderField) => ALIASES[f].map((a) => byKey.get(a)).find((v) => v !== undefined && v !== null);
  const rawPhone = toText(pick('phone'));
  const phone = rawPhone ? normalizePhone(rawPhone) : undefined;
  return compact({
    name: toText(pick('name')),
    phone,
    phone_source: phone ? 'customer' : undefined,
    city: toText(pick('city')),
    address: toText(pick('address')),
    quantity: toQuantity(pick('quantity')),
    product: toText(pick('product')),
  });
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
