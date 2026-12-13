/**
 * Handoff rules that need more than the current message: anger twice in a row, the same question
 * again and again, and changes to an order that is already placed. Pure functions; core/reply.ts acts.
 */
import type { Rules } from '../config/rules.js';
import { detectLanguage } from './language.js';
import { normalizeCloser } from './noReply.js';
import { type RuleMatch, containsPhrase, matchHandoffRule } from './ruleEngine.js';

const QUESTION_WORDS =
  /[?؟]|(?:^|\s)(?:kya|kia|kitna|kitne|kitni|kab|kahan|kaise|kaisa|konsa|kaunsa|price|rate|how|what|when|where|which|who|why|can|do|is|are|کیا|کتنا|کتنے|کتنی|کب|کہاں|کیسے|قیمت)(?:\s|$)/iu;
/** Two messages are the same question when they share this part of their words. */
const SAME_WORDS = 0.8;

function isSameQuestion(a: string, b: string): boolean {
  const [x, y] = [new Set(a.split(' ')), new Set(b.split(' '))];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / new Set([...x, ...y]).size >= SAME_WORDS;
}

export interface ChatRuleInput {
  texts: readonly string[];
  /** The customer's older messages, oldest first. */
  earlierTexts: readonly string[];
  /** This chat placed an order not long ago. */
  hasOrder: boolean;
}

export function matchChatRule(t: ChatRuleInput, config: Rules['handoff_rules']): RuleMatch | null {
  const language = detectLanguage(t.texts);
  if (t.hasOrder) {
    const change = matchHandoffRule(t.texts, config.after_order_rules);
    if (change) return change;
  }

  const all = [...t.earlierTexts, ...t.texts].map(normalizeCloser).filter(Boolean);
  const isAngry = (text: string | undefined) => text !== undefined && config.anger_phrases.some((p) => containsPhrase(text, p));
  if (isAngry(all.at(-1)) && isAngry(all.at(-2))) {
    return { rule: 'angry_twice', reason: 'Customer is angry (2 messages in a row)', phrase: '', language };
  }

  const last = t.texts.at(-1) ?? '';
  const question = normalizeCloser(last);
  if (!question || !QUESTION_WORDS.test(last)) return null;
  const asked = 1 + t.earlierTexts.filter((e) => isSameQuestion(normalizeCloser(e), question)).length;
  if (asked < config.same_question_times) return null;
  return { rule: 'same_question', reason: `Customer asked the same question ${asked} times`, phrase: '', language };
}
