/**
 * Handoff rules of one business (businesses/<id>/rules.yaml, handoff), checked before the AI and
 * after the shared rules of /rules.yaml. Pure functions; core/reply.ts acts on the result.
 */
import type { BusinessHandoff } from '../business/registry.js';
import { toPlainText } from '../pricing/guard.js';
import { detectLanguage } from './language.js';
import { type RuleMatch, matchHandoffRule } from './ruleEngine.js';

export const TOO_MANY_PIECES = 'too_many_pieces';

export interface TurnMessage {
  /** WhatsApp message type: text, image, audio... */
  type: string;
  text: string;
}

/** Words that may stand between the number and the product: "60 SG shirts", "50 round neck shirts". */
const BETWEEN = String.raw`(?:(?:x|sg|nc|dtf|uv|pvc|rfid|nfc|id|sublimation|round|neck|polo|collar|plain|printed|custom|black|white|inner|mat|china|tote|paper|visiting|buckle|chap|t|tee|key|ٹی)[\s-]+){0,4}`;
const PLURAL = String.raw`(?:pieces|pcs|items|units|copies|prints|shirts|tshirts|tees|hoodies|polos|mugs|caps|bags|totes|pens|cards|bottles|stickers|shields|keychains|chains|banners|posters|عدد|پیس|شرٹس|مگز|کارڈز|کیپس|ٹوپیاں|بوتلیں|بیگز)`;
const SINGULAR = String.raw`(?:piece|pc|shirt|tshirt|hoodie|polo|mug|cap|bag|tote|pen|card|bottle|sticker|shield|keychain|chain|banner|poster|flex|شرٹ|مگ|کارڈ|کیپ|بیگ)`;
/** "700 shirt ki" is a price, "50 mug ka rate" a quantity. */
const NOT_A_PRICE = String.raw`(?!\s+(?:ki|ka|ke)\s+(?!rate\b|total\b|kitn|kya\b))(?!\s+ki\s+price\b)`;
const COUNT = String.raw`(?<count>\d{1,3}(?:,\d{3})+|\d{1,6})`;

/** Not after "Rs" or a size ("12x24 shirts"). What these miss is caught by the calculator's own limit. */
const PIECES_RES: readonly RegExp[] = [
  new RegExp(
    String.raw`(?<![\d.,+])(?<!(?:\brs\b\.?|\bpkr\b|\d\s*(?:[x×]|by))\s*)${COUNT}\s*(?<times>k\b|dozens?\b|darjan\b|درجن)?\s*${BETWEEN}(?:${PLURAL}|${SINGULAR}${NOT_A_PRICE})(?!\p{L})`,
    'giu',
  ),
  // "qty 100", "quantity: 25"
  new RegExp(String.raw`\b(?:qty|quantity|tadad)\s*[:=-]?\s*${COUNT}(?!\d)`, 'giu'),
  // "mugs 100", "shirts: 50 chahiye", but not "shirts 24x24" or "shirt 500 mein"
  new RegExp(
    String.raw`(?<!\p{L})(?:${PLURAL}|${SINGULAR})\s*[:=-]?\s*${COUNT}(?![\d.,]*\d)(?!\s*(?:[x×]|by\b|in\b|inch|ft\b|feet\b|/-|rs\b|rupe|rupa|per\b|ki\b|ka\b|ke\b|mein\b|main\b|me\b|final\b|"))`,
    'giu',
  ),
];

function readPieces(m: RegExpMatchArray): number {
  const times = m.groups?.times?.toLowerCase();
  const factor = !times ? 1 : times === 'k' ? 1_000 : 12;
  return Number((m.groups?.count ?? '0').replaceAll(',', '')) * factor;
}

/** The largest number of pieces of one product in these messages; 0 if none is mentioned. */
function mostPieces(texts: readonly string[]): number {
  const found = texts.map(toPlainText).flatMap((t) => PIECES_RES.flatMap((re) => [...t.matchAll(re)].map(readPieces)));
  return Math.max(0, ...found);
}

/**
 * The first rule of this business that the customer's messages match, or null.
 * `earlierTexts` (the customer's older messages) give the language when only a photo or voice note came.
 */
export function matchBusinessRule(
  turn: readonly TurnMessage[],
  handoff: BusinessHandoff | null,
  earlierTexts: readonly string[] = [],
): RuleMatch | null {
  if (!handoff) return null;
  const texts = turn.map((m) => m.text);
  const language = detectLanguage(texts.some((t) => t.trim()) ? texts : earlierTexts);

  const media = turn.find((m) => (handoff.media as readonly string[]).includes(m.type));
  if (media) return { rule: 'media', reason: `Customer sent media (${media.type})`, phrase: media.type, language };

  const pieces = mostPieces(texts);
  if (pieces > handoff.maxPieces) {
    const reason = `More than ${handoff.maxPieces} pieces: ${pieces}`;
    return { rule: TOO_MANY_PIECES, reason, phrase: String(pieces), language };
  }
  return matchHandoffRule(texts, handoff.rules);
}
