/**
 * Handoff rules of one business (businesses/<id>/rules.yaml, handoff), checked before the AI and
 * after the shared rules of /rules.yaml. Pure functions; core/reply.ts acts on the result.
 */
import type { BusinessHandoff } from '../business/registry.js';
import { type ReplyLanguage, detectLanguage } from './language.js';
import { type RuleMatch, matchHandoffRule } from './ruleEngine.js';

export const TOO_MANY_PIECES = 'too_many_pieces';

export interface TurnMessage {
  /** WhatsApp message type: text, image, audio... */
  type: string;
  text: string;
}

export function matchMedia(turn: readonly TurnMessage[], types: readonly string[], language: ReplyLanguage): RuleMatch | null {
  const media = turn.find((m) => types.includes(m.type));
  return media ? { rule: 'media', reason: `Customer sent media (${media.type})`, phrase: media.type, language } : null;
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

  return matchMedia(turn, handoff.media, language) ?? matchHandoffRule(texts, handoff.rules);
}
