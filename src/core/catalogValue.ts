/**
 * Value of an order from the fixed catalogue prices in knowledge.md ("### P-01 ..." with lines like
 * "- 8x12: 512"). For businesses without a price calculator. Plain code, never the AI: the value is
 * only used for the owner's alert and the high-value rule.
 */
import type { OrderDraft } from './orderExtraction.js';

type Prices = ReadonlyMap<string, number>;
export type Catalog = ReadonlyMap<string, Prices>;

export interface CatalogValue {
  /** Known only when every product has a clear size and quantity. */
  exact: number | null;
  /** The most it can be, with the most expensive size where the size is not clear. */
  most: number;
}

export const PRODUCT_CODE_RE = /\b([PKD])\s?-?\s?(\d{1,3})\b/gi;
const codeOf = (letter: string, digits: string) => `${letter.toUpperCase()}-${Number(digits)}`;
/**
 * "8 x 12", "8 by 12" and "8×12" become "8x12". Both numbers are taken, so in "8x8 x 2" the 2 stays
 * a quantity; the quantity in "P-09 x7" also stays apart.
 */
const sizeKey = (text: string) =>
  text.toLowerCase().replace(/(\d+)(?:\s+(?:x|×|\*|by)\s+|[x×*])(\d+)/g, '$1x$2').trim();
/** "x 2", "x2" or "(2 pcs)" after a product. */
const OWN_QUANTITY_RE = /\sx\s?(\d{1,4})\b|\(?\b(\d{1,4})\s*(?:pcs|pc|pieces|piece|nos)\b/;

/** Product code -> size -> price. Prices that are not confirmed are already hidden in the text. */
export function readCatalog(knowledge: string): Catalog {
  const catalog = new Map<string, Prices>();
  for (const section of knowledge.split(/^#+\s+/m)) {
    const heading = /^([PKD])-(\d{1,3})\b/.exec(section);
    if (!heading?.[1] || !heading[2]) continue;
    const prices = [...section.matchAll(/^-\s+([^:\n]+):\s*(\d+)\s*$/gm)].map((m) => [sizeKey(m[1] ?? ''), Number(m[2])] as const);
    catalog.set(codeOf(heading[1], heading[2]), new Map(prices));
  }
  return catalog;
}

/**
 * A code as customers type it: "p o9", "P09", "p9", "p1o". With a space and no zero only P counts and
 * never before a quantity or size word, because "k 2 piece" and "d 2" are normal Roman Urdu.
 */
const TYPED_CODE_RE = new RegExp(
  [
    String.raw`\b(?<joined>[PKD])-?(?<a>[O0]?[1-9]|[1-9][\dO])\b`,
    String.raw`\b(?<spaced>[PKD])(?:\s+-?\s*|-\s+)(?<b>[O0][1-9])\b(?!\s*(?:pieces?|pcs?)\b)`,
    String.raw`\b(?<p>P)\s+(?<c>[1-9][\dO]?)\b(?!\s*(?:pieces?|pcs?|baje|x|×)(?![a-z]))`,
  ].join('|'),
  'gi',
);

/** Product codes written as in the catalogue ("p o9" -> "P-09"), so the AI does not have to guess. */
export function standardCodes(text: string, catalog: Catalog): string {
  return text.replace(TYPED_CODE_RE, (typed: string, ...rest: unknown[]) => {
    const g = rest.at(-1) as Record<string, string | undefined>;
    const letter = (g.joined ?? g.spaced ?? g.p ?? '').toUpperCase();
    const digits = (g.a ?? g.b ?? g.c ?? '').replace(/o/gi, '0');
    return catalog.has(codeOf(letter, digits)) ? `${letter}-${String(Number(digits)).padStart(2, '0')}` : typed;
  });
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text: string, size: string) =>
  new RegExp(String.raw`(?<![\p{L}\d.])${escapeRe(size)}(?![\p{L}\d]|\.\d)`, 'u').test(text);

interface Item {
  /** Price per piece: the named size, or the dearest size when it is not clear. */
  price: number;
  isSizeClear: boolean;
  quantity: number | undefined;
}

/** undefined = no product code that is in the catalogue. */
export function catalogValue(order: OrderDraft, catalog: Catalog): CatalogValue | undefined {
  const product = order.product ?? '';
  const codes = [...product.matchAll(PRODUCT_CODE_RE)];
  const items = codes.flatMap((m, i): Item[] => {
    const prices = catalog.get(codeOf(m[1] ?? '', m[2] ?? ''));
    if (!prices || prices.size === 0) return [];
    const text = sizeKey(product.slice(m.index, codes[i + 1]?.index));
    const named = [...prices].filter(([size]) => mentions(text, size)).map(([, price]) => price);
    const options = named.length > 0 ? named : [...prices.values()];
    const own = OWN_QUANTITY_RE.exec(text);
    const ownQuantity = own ? Number(own[1] ?? own[2]) : undefined;
    const quantity = codes.length === 1 ? (ownQuantity ?? order.quantity) : ownQuantity;
    return [{ price: Math.max(...options), isSizeClear: options.length === 1, quantity }];
  });
  if (items.length === 0) return undefined;

  const known = items.filter((i) => i.quantity !== undefined);
  const unknown = items.filter((i) => i.quantity === undefined);
  const knownValue = known.reduce((sum, i) => sum + i.price * (i.quantity ?? 0), 0);
  // The other pieces of the order, each at most at the dearest of the products without a quantity.
  const knownPieces = known.reduce((sum, i) => sum + (i.quantity ?? 0), 0);
  const otherPieces = Math.max(unknown.length, (order.quantity ?? unknown.length) - knownPieces);
  const most = knownValue + (unknown.length > 0 ? Math.max(...unknown.map((i) => i.price)) * otherPieces : 0);
  const isClear = items.length === codes.length && unknown.length === 0 && items.every((i) => i.isSizeClear);
  return { exact: isClear ? most : null, most };
}
