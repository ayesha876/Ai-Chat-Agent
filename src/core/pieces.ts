/** Counts the pieces that a customer writes about, all products together. Pure functions. */
import { toPlainText } from '../pricing/guard.js';
import { PRODUCT_CODE_RE } from './catalogValue.js';

/** Words that may stand between the number and the product: "60 SG shirts", "50 round neck shirts". */
const BETWEEN = String.raw`(?:(?:x|sg|nc|dtf|uv|pvc|rfid|nfc|id|sublimation|round|neck|polo|collar|plain|printed|custom|black|white|inner|mat|china|tote|paper|visiting|buckle|chap|t|tee|key|wooden|wood|serving|small|medium|large|ٹی)[\s-]+){0,4}`;
const PLURAL = String.raw`(?:pieces|pcs|sets|items|units|copies|prints|shirts|tshirts|tees|hoodies|polos|mugs|caps|bags|totes|pens|cards|bottles|stickers|shields|keychains|chains|banners|posters|trays|baskets|crates|boxes|stands|عدد|پیس|شرٹس|مگز|کارڈز|کیپس|ٹوپیاں|بوتلیں|بیگز)`;
const SINGULAR = String.raw`(?:piece|pc|set|shirt|tshirt|hoodie|polo|mug|cap|bag|tote|pen|card|bottle|sticker|shield|keychain|chain|banner|poster|flex|tray|basket|crate|box|stand|شرٹ|مگ|کارڈ|کیپ|بیگ)`;
/** "700 shirt ki" is a price, "50 mug ka rate" a quantity. */
const NOT_A_PRICE = String.raw`(?!\s+(?:ki|ka|ke)\s+(?!rate\b|total\b|kitn|kya\b))(?!\s+ki\s+price\b)`;
const COUNT = String.raw`(?<count>\d{1,3}(?:,\d{3})+|\d{1,6})`;

/** What follows a quantity in "mugs 10": not a unit, a date or a price ("mugs 25 dec", "shirt 500 mein"). */
const QUANTITY_END = String.raw`\s*(?:$|[,.;:!?؟،\n+&)]|(?:chah?i?ye|chahie|aur|or|and|ya|please|plz|only|kar|de|dein|dena|lene|leni|lena|bhej|order|${PLURAL}|${SINGULAR}|چاہیے|چاہئے|اور)(?!\p{L}))`;

/** Not after "Rs" or a size ("12x24 shirts"). What these miss is caught by core/bulkOrder.ts, from the AI's order. */
const PIECES_RES: readonly RegExp[] = [
  new RegExp(
    String.raw`(?<![\d.,+])(?<!(?:\brs\b\.?|\bpkr\b|\d\s*(?:[x×]|by))\s*)${COUNT}\s*(?<times>k\b|dozens?\b|darjan\b|درجن)?\s*${BETWEEN}(?<noun>${PLURAL}|${SINGULAR}${NOT_A_PRICE})(?!\p{L})`,
    'giu',
  ),
  // "qty 100", "quantity: 25"
  new RegExp(String.raw`\b(?:qty|quantity|tadad)\s*[:=-]?\s*${COUNT}(?!\d)`, 'giu'),
  // "mugs 100", "shirts: 50 chahiye", but not "shirts 24x24" or "shirt 500 mein"
  new RegExp(
    String.raw`(?<!\p{L})(?<noun>${PLURAL}|${SINGULAR})\s*[:=-]?\s*${COUNT}(?![\d.,]*\d)(?=${QUANTITY_END})`,
    'giu',
  ),
];

function readPieces(m: RegExpMatchArray): number {
  const times = m.groups?.times?.toLowerCase();
  const factor = !times ? 1 : times === 'k' ? 1_000 : 12;
  return Number((m.groups?.count ?? '0').replaceAll(',', '')) * factor;
}

/** Numbers in words that make an order big on their own, and the small ones before "dozen". */
const WORDS: readonly (readonly [number, string])[] = [
  [20, 'twenty|bees|بیس'],
  [25, 'twenty[ -]five|pachees|pachis|پچیس'],
  [30, String.raw`thirty|تیس|(?<!\d\s*)tees(?=\s+(?:${PLURAL}|${SINGULAR}))`], // "5 tees" are T-shirts
  [40, 'forty|chalis|chalees|چالیس'],
  [50, 'fifty|pachas|پچاس'],
  [100, 'hundred|sau|سو'],
  [1, '(?:ek|aik|one|a|ایک)(?=\\s+(?:dozen|darjan|درجن))'],
  [2, '(?:do|two|دو)(?=\\s+(?:dozen|darjan|درجن))'],
  [3, '(?:teen|three|تین)(?=\\s+(?:dozen|darjan|درجن))'],
];
const WORD_RES = WORDS.map(([value, words]) => ({ value, re: new RegExp(String.raw`(?<!\p{L})(?:${words})(?!\p{L}|[ -]five)`, 'giu') }));
const withDigits = (text: string) => WORD_RES.reduce((t, { value, re }) => t.replace(re, String(value)), text);

/** Words for pieces of any product, as opposed to "shirts" or "mugs". */
const ANY_PRODUCT_RE = /^(?:pieces?|pcs?|sets?|items?|units?|copies|prints|عدد|پیس)?$/iu;
/** Between two numbers: "25 mugs, nahi 10 mugs" is 10, "10 shirts ya 15 shirts" at most 15. */
const CORRECTS_RE = /(?<!\p{L})(?:nahi|nahin|not|instead|نہیں)\s*[,.]?\s*(?:sirf|only|bas)?\s*$/iu;
const EITHER_RE = /(?<!\p{L})(?:ya|یا)\s*$/iu;
/** The same number again, to ask about it: "12 shirts chahiye, 12 shirts ka rate?" */
const ASKS_AGAIN_RE = /^\s*(?:(?:ka|ki|ke|کا|کی|کے)\s+)?(?:rate|price|total|kitn|cost|ریٹ|قیمت)/iu;
const EACH_RE = /(?<![\d.,])(\d{1,4})\s*(?:pieces?|pcs?)\s+(?:each|har ek|har aik|of each)(?!\p{L})/iu;
const STATED_ITEMS_RE = /(?<![\d.,])(\d{1,2})\s+(?:items|products|designs)(?!\p{L})/iu;
const STATED_TOTAL_RE = /\btotal\s+(\d{1,6})\s*(?:pieces?|pcs?|items)\b/giu;

const sum = (values: Iterable<number>): number => [...values].reduce((a, b) => a + b, 0);

/** The named products added up, or the general number ("14 pieces") if that is larger. */
function countWith(re: RegExp, text: string): number {
  const perProduct = new Map<string, number>();
  let end = 0;
  for (const m of text.matchAll(re)) {
    const noun = (m.groups?.noun ?? '').toLowerCase();
    const key = ANY_PRODUCT_RE.test(noun) ? '' : noun.replace(/s$/, '');
    const before = text.slice(end, m.index);
    end = m.index + m[0].length;
    if (key === '' && /\btotal\s*$/i.test(before)) continue;
    const pieces = readPieces(m);
    const soFar = perProduct.get(key) ?? 0;
    const isRepeated = soFar === pieces && ASKS_AGAIN_RE.test(text.slice(end));
    const isOneOfThem = isRepeated || EITHER_RE.test(before);
    perProduct.set(key, CORRECTS_RE.test(before) ? pieces : isOneOfThem ? Math.max(soFar, pieces) : soFar + pieces);
  }
  const general = perProduct.get('') ?? 0;
  return Math.max(general, sum(perProduct.values()) - general);
}

/** WhatsApp's own limit for one text; also keeps the patterns fast on any input. */
const MAX_TEXT_CHARS = 4096;

/** Pieces in these messages, all products together; 0 if none is mentioned. */
export function piecesIn(texts: readonly string[]): number {
  const text = texts.map((t) => toPlainText(t.slice(0, MAX_TEXT_CHARS))).join('\n');
  const codes = new Set([...text.matchAll(PRODUCT_CODE_RE)].map((m) => `${m[1]}${Number(m[2])}`.toLowerCase())).size;
  const plain = withDigits(text.replace(PRODUCT_CODE_RE, ' , ')); // "P-50 tray" is not 50 trays
  const each = Number(EACH_RE.exec(plain)?.[1] ?? 0) * Math.max(codes, Number(STATED_ITEMS_RE.exec(plain)?.[1] ?? 1));
  const totals = [...plain.matchAll(STATED_TOTAL_RE)].map((m) => Number(m[1]));
  return Math.max(each, ...totals, ...PIECES_RES.map((re) => countWith(re, plain)));
}
