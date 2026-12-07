/**
 * Free routing decisions (pure, no database, no API): which business an ad or a customer turn
 * belongs to. core/businessRouter.ts applies them to a chat.
 */
import { rules } from '../config/rules.js';
import { normalizeCloser } from '../core/noReply.js';
import { containsPhrase } from '../core/ruleEngine.js';
import type { BusinessId } from './ids.js';
import { type Business, allBusinesses } from './registry.js';

export function businessForAd(adId: string | undefined, list: readonly Business[] = allBusinesses): BusinessId | null {
  if (!adId) return null;
  return list.find((b) => b.adIds.has(adId))?.id ?? null;
}

const hasAny = (normalized: readonly string[], words: readonly string[]) =>
  words.some((w) => normalized.some((t) => containsPhrase(t, w)));

/** Businesses whose products the customer clearly names (strong words or a product code). */
export function clearlyNamed(texts: readonly string[], list: readonly Business[] = allBusinesses): BusinessId[] {
  const normalized = texts.map(normalizeCloser);
  const codeRe = new RegExp(rules.audience.product_code_pattern, 'i');
  const hasCode = texts.some((t) => codeRe.test(t));
  return list
    .filter((b) => hasAny(normalized, b.routing.strongKeywords) || (b.routing.usesProductCodes && hasCode))
    .map((b) => b.id);
}

/**
 * The one business the words point to, or null. Clear words decide first ("tray par logo" is
 * wood); weak words only count when there are no clear ones. Words from both = not decided.
 */
export function businessForText(texts: readonly string[], list: readonly Business[] = allBusinesses): BusinessId | null {
  const clear = clearlyNamed(texts, list);
  if (clear.length > 0) return clear.length === 1 ? (clear[0] ?? null) : null;
  const normalized = texts.map(normalizeCloser);
  const weak = list.filter((b) => hasAny(normalized, b.routing.weakKeywords));
  return weak.length === 1 ? (weak[0]?.id ?? null) : null;
}
