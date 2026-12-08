/**
 * Handoff rules of one business (businesses/<id>/rules.yaml, handoff), checked before the AI and
 * after the shared rules of /rules.yaml. Pure functions; core/reply.ts acts on the result.
 */
import type { BusinessHandoff } from '../business/registry.js';
import { toPlainText } from '../pricing/guard.js';
import { detectLanguage } from './language.js';
import { type RuleMatch, matchHandoffRule } from './ruleEngine.js';

export interface TurnMessage {
  /** WhatsApp message type: text, image, audio... */
  type: string;
  text: string;
}

export interface BusinessRuleMatch extends RuleMatch {
  /** Number of pieces the customer asked for, when that is the reason. */
  pieces?: number;
}

/** Words that may stand between the number and the product: "60 SG shirts", "50 round neck shirts". */
const BETWEEN = String.raw`(?:(?:sg|nc|dtf|uv|pvc|rfid|nfc|sublimation|round|neck|polo|collar|plain|printed|custom|black|white|inner|mat|china|tote|paper|visiting|buckle|chap|t)[\s-]+){0,3}`;
const ITEMS = String.raw`(?:pieces?|pcs?|shirts|tshirts|mugs|caps|bags|totes|pens|cards|bottles|stickers|shields|keychains|banners|عدد|پیس|شرٹس?|مگ|کارڈز?|ٹوپیاں|بوتلیں)`;
/** Not after "Rs" or a size ("12x24 shirts"). Anything this misses is caught by the calculator's own limit. */
const PIECES_RE = new RegExp(
  String.raw`(?<![\d.,+])(?<!(?:\brs\b\.?|\bpkr\b|\d\s*[x×]|\bby\b)\s*)(\d{1,3}(?:,\d{3})+|\d{1,6})\s*${BETWEEN}${ITEMS}(?!\p{L})`,
  'giu',
);

/** The largest number of pieces of one product in these messages; 0 if none is mentioned. */
function mostPieces(texts: readonly string[]): number {
  const found = texts.flatMap((t) => [...toPlainText(t).matchAll(PIECES_RE)].map((m) => Number((m[1] ?? '0').replaceAll(',', ''))));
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
): BusinessRuleMatch | null {
  if (!handoff) return null;
  const texts = turn.map((m) => m.text);
  const language = detectLanguage(texts.some((t) => t.trim()) ? texts : earlierTexts);

  const media = turn.find((m) => (handoff.media as readonly string[]).includes(m.type));
  if (media) return { rule: 'media', reason: `Customer sent media (${media.type})`, phrase: media.type, language };

  const pieces = mostPieces(texts);
  if (pieces > handoff.maxPieces) {
    const reason = `More than ${handoff.maxPieces} pieces: ${pieces}`;
    return { rule: 'too_many_pieces', reason, phrase: String(pieces), language, pieces };
  }
  return matchHandoffRule(texts, handoff.rules);
}
