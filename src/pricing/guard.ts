/**
 * Reply guard: the last check before a printing reply is sent. Every amount in it must come from
 * the price engine or be a rupee amount in knowledge.md. The customer's own numbers do not count:
 * "500 mein de do" must never become "theek hai, Rs 500".
 */
import type { Quote } from './engine.js';

const CURRENCY = String.raw`(?:\brs\b[.:]?|\brs[.:]?(?=\d)|₨|\bpkr\b|\brupees?\b|\brup[ae]y[ae]?\b|روپے|روپیہ|روپۓ)`;
const NUMBER = String.raw`\d+(?:,\d{2,3})*(?:\.\d+)?`;
const THOUSAND = String.raw`(?:k\b|ha+z+a+r\b|thousand\b|ہزار)`;
const HUNDRED = String.raw`(?:sau\b|hundred\b|سو(?!\p{L}))`;
const LAKH = String.raw`(?:lakhs?\b|لاکھ)`;

/** A multiplier word without digits in front ("barah sau"): an amount nobody can check. */
const IN_WORDS_RE = new RegExp(String.raw`(?<![\d.,]\s*)(?:\bha+z+a+r\b|\bthousand\b|ہزار|\bsau\b|\bhundred\b|(?<!\p{L})سو(?!\p{L})|\blakhs?\b|لاکھ)`, 'iu');
const AMOUNT_RE = new RegExp(
  String.raw`(?:(?<before>${CURRENCY}\s*)|(?<!\d)(?<!\d[.,]))(?<number>${NUMBER})(?:\s*(?<times>${THOUSAND}|${HUNDRED}|${LAKH}))?(?<after>\s*(?:/-|${CURRENCY}|(?:per|fi|/)\s*(?:piece|pc|shirt|sq)|each\b))?`,
  'giu',
);

/** "fifty each", "pachas per piece": a price in words without a currency. */
const WORD_PRICE_RE =
  /\b(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|das|bees|tees|chalis|pachas|saath|sattar|assi|nabbe)\s+(?:each\b|(?:per|fi)\s)/iu;
/** "99 mein ho jayega", "rate 50 hai": too small to count as a price without these words. */
const SMALL_PRICE_RE = /\b(?:price|rate|qeemat|keemat)\s*(?:is|hai|:|=)?\s*(\d+)(?![\d,.]*\d)|(?<![\d,.])(\d+)\s*(?:mein|main|final|only|میں)(?!\p{L})/giu;
/** "total Rs 1250": the number after it must be an order total, unless it says "per piece total". */
const STATED_TOTAL_RE = new RegExp(
  String.raw`(?<!per piece\s*)(?<!per shirt\s*)(?:\btotal\b|\bkul\b|ٹوٹل)\s*(?:price|amount|is|hai|:|=)?\s*(?:${CURRENCY}\s*)?(${NUMBER})(?!\s*(?:/-\s*)?(?:per\b|each\b|pieces?\b|pcs?\b))`,
  'giu',
);
/** Offers nobody approved. */
const HALF_PRICE_RE = /\bhalf[\s-]price\b|\ba+dh[iay]\s+(?:price|qeemat|keemat|rate)\b|آدھی\s+قیمت/iu;
const OFFER = String.raw`(?:\bdiscount\w*|\bmu+fa?t\b|\bfree\s+(?:design|delivery|shipping|print|piece|shirt|mug|of\b)\w*|مفت|رعایت|ڈسکاؤنٹ)`;
const OFFER_RE = new RegExp(OFFER, 'iu');
/** "discount nahi", "cannot give a discount": only these refusals right next to the offer count. */
const REFUSAL_RE = new RegExp(
  String.raw`${OFFER}\s+(?:(?:is|are|bhi|possible|available|mumkin|allowed)\s+)?(?:nahi|nahin|not|نہیں)(?!\p{L})(?!\s+(?:to|only|just)\b)|\b(?:cannot|can not|can['’]t|do not|don['’]t|never)\s+(?:(?:give|offer|provide|do|have|any|a|you)\s+){1,4}${OFFER}|\bno\s+${OFFER}`,
  'giu',
);
const NEGATION_RE = /\b(?:nahi|nahin|nai|no|not|cannot|never)\b|n['’]t\b|نہیں/iu;
/** Discounts do not exist here, so no percentage may be promised. */
const PERCENT_RE = /%|٪|\bper\s?cent|\bfe+sad\b|\bfi\s?sad\b|فیصد/iu;
/** After a house or shop number these words mean it was a price: "block 900 final". */
const NO_PRICE_WORD_AHEAD = String.raw`(?!\s*(?:k\b|/-|mein\b|main\b|final\b|total\b|per\b|each\b|only\b|ha+z+a+r\b|sau\b|${CURRENCY}))`;

/** Text that contains numbers but no price: sizes, quantities, phone numbers, house numbers. */
const NOT_PRICES: readonly RegExp[] = [
  // Sizes up to 200, the largest the engine accepts: "999 x 12" is a price times a quantity.
  /(?<![\d.,])(?:1?\d{1,2}|200)(?:\.\d+)?\s*(?:x|×|by)\s*(?:1?\d{1,2}|200)(?:\.\d+)?(?![\d,])/giu,
  // Pakistani mobile numbers only, so "1200 - 14000" stays a price.
  /(?<![\d+])(?:\+|00)?(?:92|0)[\s-]?3\d{2}[\s-]?\d{7}(?!\d)/gu,
  // "flat 900" is how a discount is worded, so a flat needs "no" or "#".
  new RegExp(
    String.raw`\b(?:(?:house|street|block|plot|makan|gali|sector|phase|road|shop|floor)\s*(?:no\.?|number|#)?|flat\s*(?:no\.?|number|#))\s*\d{1,4}(?![\d,.]*\d)${NO_PRICE_WORD_AHEAD}`,
    'giu',
  ),
  // Plural only: "700 shirt ki" is a price, "120 shirts" a quantity.
  /(?<![\d,.])\d+\s*(?:pieces?|pcs?|inch(?:es)?|ft|feet|shirts|mugs|caps|bags|pens|cards|bottles|stickers|عدد|انچ|فٹ)(?!\p{L})(?!\s*(?:rs|rupees|rupay)\b)/giu,
];
/** Smaller numbers without "Rs" or "per piece" are counts or days, not prices. */
const SMALLEST_BARE_PRICE = 100;

/** Normal letters and digits (no fullwidth or styled ones), without WhatsApp formatting or invisible characters that could split "Rs" from its number. */
export const toPlainText = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[*_~`­​-‏‪-‮⁠-⁩﻿]/g, '')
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
  const small = [...unmarkedText.matchAll(SMALL_PRICE_RE)].map((m) => ({ value: Number(m[1] ?? m[2]), marked: false }));
  return [
    ...marked.map((m) => read(m, true)),
    ...bare.map((m) => read(m, false)).filter((a) => a.value >= SMALLEST_BARE_PRICE),
    ...small,
  ];
}

interface Allowed {
  /** May be stated as they are. */
  full: Set<number>;
  /** Price of the printing alone: the reply must say so. */
  printingOnly: Set<number>;
  /** Price of the product alone: the reply must say that printing is not included. */
  withoutPrinting: Set<number>;
}

function allowedAmounts(quotes: readonly Quote[], knowledge: string, stated: ReadonlySet<number>): Allowed {
  const full = new Set(
    findAmounts(toPlainText(knowledge))
      .filter((a) => a.marked)
      .map((a) => a.value),
  );
  const printingOnly = new Set<number>();
  const withoutPrinting = new Set<number>();
  for (const q of quotes) {
    if (q.status === 'needs_owner' && q.printing_only) {
      printingOnly.add(q.printing_only.per_piece).add(q.printing_only.order_total);
    }
    if (q.status !== 'ok') continue;
    const { plain, printing, total } = q.per_piece;
    const target = q.printing_only ? printingOnly : q.without_printing ? withoutPrinting : full;
    target.add(total).add(q.order_total);
    // Parts of a full price: fine in "750 + 500 = 1250", wrong as the price of the printed product.
    if (printing > 0 && plain > 0 && stated.has(total)) full.add(plain).add(printing);
  }
  return { full, printingOnly, withoutPrinting };
}

/** "Printed bottle" is the product, not the printing. */
const MENTIONS_PRINTING_RE = /\bprint(?:ing|s)?\b|پرنٹ|چھپائی|chapai/iu;
const NOT_INCLUDED_RE = /\bplain\b|\bwithout\b|\bba?gha?ir\b|\bbina\b|\bextra\b|\balag\b|\bsada\b|بغیر|سادہ|الگ/iu;

/** Per-piece prices given as the total of an order of several pieces. */
function wrongTotals(text: string, quotes: readonly Quote[]): number[] {
  const ok = quotes.filter((q) => q.status === 'ok');
  const orderTotals = new Set(ok.map((q) => q.order_total));
  const perPiece = new Set(ok.map((q) => q.per_piece.total));
  const stated = [...text.matchAll(STATED_TOTAL_RE)].map((m) => Number((m[1] ?? '').replaceAll(',', '')));
  return stated.filter((v) => perPiece.has(v) && !orderTotals.has(v));
}

/** "50% advance" or "advance 50%". */
const ADVANCE_RE = /(?<![\d.,])(\d{1,3})\s*%\s*advance\b|\badvance\s+(\d{1,3})\s*%/giu;
const advancePercent = (m: readonly (string | undefined)[]) => Number(m[1] ?? m[2]);

/** The reply without the advance that the knowledge asks for; any other percentage stays in. */
function withoutAdvance(text: string, knowledge: string): string {
  const known = new Set([...toPlainText(knowledge).matchAll(ADVANCE_RE)].map(advancePercent));
  return text.replace(ADVANCE_RE, (...m: string[]) => (known.has(advancePercent(m)) ? 'advance' : (m[0] ?? '')));
}

function offersDiscount(text: string, knowledge: string): boolean {
  return PERCENT_RE.test(withoutAdvance(text, knowledge)) || HALF_PRICE_RE.test(text) || OFFER_RE.test(text.replace(REFUSAL_RE, ' '));
}

/** Returns what is wrong with the prices in this reply; empty = it may be sent. */
export function checkReplyPrices(reply: string, quotes: readonly Quote[], knowledge: string): string[] {
  const text = toPlainText(reply);
  const values = [...new Set(findAmounts(text).map((a) => a.value))];
  const { full, printingOnly, withoutPrinting } = allowedAmounts(quotes, knowledge, new Set(values));
  // A currency that belongs to no readable number ("pachas rupay") is refused too.
  const loneCurrency = new RegExp(CURRENCY, 'iu').test(text.replace(AMOUNT_RE, ' '));
  const inWords = loneCurrency || IN_WORDS_RE.test(text) || WORD_PRICE_RE.test(text);
  const problems = [
    ...(inWords ? ['an amount is written in words: use digits'] : []),
    ...(offersDiscount(text, knowledge) ? ['a percentage, discount or free extra is not allowed'] : []),
    ...(/[^\P{Nd}0-9]/u.test(text) ? ['write numbers in normal digits'] : []),
    ...wrongTotals(text, quotes).map((v) => `${v} is the price per piece, not the order total`),
  ];
  const unknown = values.filter((v) => !full.has(v) && !printingOnly.has(v) && !withoutPrinting.has(v));
  const saysPrinting = MENTIONS_PRINTING_RE.test(text);
  const saysNotIncluded = saysPrinting && (NOT_INCLUDED_RE.test(text) || NEGATION_RE.test(text));
  const unclear = values.filter(
    (v) => !full.has(v) && ((printingOnly.has(v) && !saysPrinting) || (withoutPrinting.has(v) && !saysNotIncluded)),
  );
  if (unclear.length > 0) {
    problems.push(`${unclear.join(', ')} is only part of the price: say if printing is included`);
  }
  return [...problems, ...unknown.map((v) => `${v} did not come from quote_price`)];
}
