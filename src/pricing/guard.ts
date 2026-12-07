/**
 * Reply guard: the last check before a printing reply is sent. Every amount in it must come from
 * the price engine or be a rupee amount in knowledge.md. The customer's own numbers do not count:
 * "500 mein de do" must never become "theek hai, Rs 500".
 */
import type { Quote } from './engine.js';

const CURRENCY = String.raw`(?:\brs\b[.:]?|\brs[.:]?(?=\d)|₨|\bpkr\b|\brupees?\b|\brup[ae]y[ae]?\b|روپے|روپیہ|روپۓ)`;
const NUMBER = String.raw`\d+(?:,\d{2,3})*(?:\.\d+)?`;
const THOUSAND = String.raw`(?:k\b|hazaa?r\b|thousand\b|ہزار)`;
const HUNDRED = String.raw`(?:sau\b|hundred\b|سو(?!\p{L}))`;
const LAKH = String.raw`(?:lakhs?\b|لاکھ)`;

/** A multiplier word without digits in front ("barah sau"): an amount nobody can check. */
const IN_WORDS_RE = new RegExp(String.raw`(?<![\d.,]\s*)(?:\bhazaa?r\b|\bthousand\b|ہزار|\bsau\b|\bhundred\b|(?<!\p{L})سو(?!\p{L})|\blakhs?\b|لاکھ)`, 'iu');
const AMOUNT_RE = new RegExp(
  String.raw`(?<before>${CURRENCY}\s*)?(?<![\d.,])(?<number>${NUMBER})(?:\s*(?<times>${THOUSAND}|${HUNDRED}|${LAKH}))?(?<after>\s*(?:/-|${CURRENCY}|(?:per|fi|/)\s*(?:piece|pc|shirt|sq)|each\b))?`,
  'giu',
);

/** Text that contains numbers but no price: sizes, quantities, phone numbers, house numbers. */
const NOT_PRICES: readonly RegExp[] = [
  // Sizes up to 200, the largest the engine accepts: "999 x 12" is a price times a quantity.
  /(?<![\d.,])(?:1?\d{1,2}|200)(?:\.\d+)?\s*(?:x|×|by)\s*(?:1?\d{1,2}|200)(?:\.\d+)?(?![\d,])/giu,
  // Pakistani mobile numbers only, so "1200 - 14000" stays a price.
  /(?<![\d+])(?:\+|00)?(?:92|0)[\s-]?3\d{2}[\s-]?\d{7}(?!\d)/gu,
  /\b(?:house|street|block|flat|plot|makan|gali|sector|phase|road|shop|floor)\s*(?:no\.?|number|#)?\s*\d+/giu,
  // Plural only: "700 shirt ki" is a price, "120 shirts" a quantity.
  /(?<![\d,.])\d+\s*(?:pieces?|pcs?|inch(?:es)?|ft|feet|shirts|mugs|caps|bags|pens|cards|bottles|stickers|عدد|انچ|فٹ)(?!\p{L})(?!\s*(?:rs|rupees|rupay)\b)/giu,
];
/** Smaller numbers without "Rs" or "per piece" are counts or days, not prices. */
const SMALLEST_BARE_PRICE = 100;

const toLatinDigits = (text: string): string =>
  text
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/٬/g, ',')
    .replace(/٫/g, '.');

function multiplier(word: string | undefined): number {
  if (!word) return 1;
  if (new RegExp(`^${THOUSAND}`, 'iu').test(word)) return 1_000;
  return new RegExp(`^${LAKH}`, 'iu').test(word) ? 100_000 : 100;
}

interface Amount {
  value: number;
  /** Written with Rs, "/-" or "per piece", so certainly a price. */
  marked: boolean;
}

function findAmounts(text: string): Amount[] {
  // Amounts with a currency are read first, so "Rs 1250 x 12" cannot hide as a size.
  const marked = [...text.matchAll(AMOUNT_RE)].filter((m) => m.groups?.before || m.groups?.after);
  const unmarkedText = NOT_PRICES.reduce((t, re) => t.replace(re, ' '), text);
  const bare = [...unmarkedText.matchAll(AMOUNT_RE)].filter((m) => !m.groups?.before && !m.groups?.after);
  const read = (m: RegExpMatchArray, isMarked: boolean): Amount => ({
    value: Number(Number((m.groups?.number ?? '').replaceAll(',', '')) * multiplier(m.groups?.times)),
    marked: isMarked,
  });
  return [...marked.map((m) => read(m, true)), ...bare.map((m) => read(m, false)).filter((a) => a.value >= SMALLEST_BARE_PRICE)];
}

interface Allowed {
  /** May be stated as they are. */
  full: Set<number>;
  /** Only part of a price: the reply must mention printing. */
  partial: Set<number>;
}

function allowedAmounts(quotes: readonly Quote[], knowledge: string): Allowed {
  const full = new Set(
    findAmounts(toLatinDigits(knowledge))
      .filter((a) => a.marked)
      .map((a) => a.value),
  );
  const partial = new Set<number>();
  for (const q of quotes) {
    if (q.status === 'needs_owner' && q.printing_only) {
      partial.add(q.printing_only.per_piece).add(q.printing_only.order_total);
    }
    if (q.status !== 'ok') continue;
    const { plain, printing, total } = q.per_piece;
    const target = q.printing_only || q.without_printing ? partial : full;
    target.add(total).add(q.order_total);
    // Parts of a full price: fine in "750 + 500 = 1250", wrong as the price of the printed product.
    if (printing > 0 && plain > 0) partial.add(plain).add(printing);
  }
  return { full, partial };
}

const MENTIONS_PRINTING_RE = /print|پرنٹ|چھپائی|chapai/iu;

/** Returns what is wrong with the prices in this reply; empty = it may be sent. */
export function checkReplyPrices(reply: string, quotes: readonly Quote[], knowledge: string): string[] {
  const text = toLatinDigits(reply);
  const { full, partial } = allowedAmounts(quotes, knowledge);
  const problems = IN_WORDS_RE.test(text) ? ['an amount is written in words: use digits'] : [];
  const values = [...new Set(findAmounts(text).map((a) => a.value))];
  const unknown = values.filter((v) => !full.has(v) && !partial.has(v));
  const needsPrinting = values.filter((v) => !full.has(v) && partial.has(v));
  if (needsPrinting.length > 0 && !MENTIONS_PRINTING_RE.test(text)) {
    problems.push(`${needsPrinting.join(', ')} is only part of the price: say if printing is included`);
  }
  return [...problems, ...unknown.map((v) => `${v} did not come from quote_price`)];
}
