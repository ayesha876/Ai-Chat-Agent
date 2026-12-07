/**
 * Deterministic handoff rules from rules.yaml (handoff_rules), checked on every customer
 * turn before the AI. A match is guaranteed behaviour: no model judgement, no LLM call.
 * Pure functions; core/reply.ts acts on the result.
 */
import { type ReplyLanguage, detectLanguage } from './language.js';
import { normalizeCloser } from './noReply.js';

export interface HandoffRule {
  name: string;
  reason: string;
  phrases: readonly string[];
  /** If a message also contains one of these, the rule does not fire for it ("refund policy?"). */
  unless?: readonly string[];
}

export interface RuleMatch {
  rule: string;
  reason: string;
  phrase: string;
  language: ReplyLanguage;
}

/**
 * Whole-word match after the same normalization as no-reply detection (case, punctuation
 * and emoji ignored), so "Refund!!" matches "refund" but "refunded" and "bulkhead" do not.
 */
export function containsPhrase(normalizedText: string, phrase: string): boolean {
  const p = normalizeCloser(phrase);
  return p.length > 0 && ` ${normalizedText} `.includes(` ${p} `);
}

/** First rule (in rules.yaml order) with a phrase in any message of the turn, or null. */
export function matchHandoffRule(turnTexts: readonly string[], rulesList: readonly HandoffRule[]): RuleMatch | null {
  const normalized = turnTexts.map(normalizeCloser);
  for (const rule of rulesList) {
    // Messages where an "unless" phrase appears are skipped for this rule (e.g. a policy question).
    const candidates = normalized.filter((t) => !(rule.unless ?? []).some((u) => containsPhrase(t, u)));
    const phrase = rule.phrases.find((p) => candidates.some((t) => containsPhrase(t, p)));
    if (phrase) return { rule: rule.name, reason: rule.reason, phrase, language: detectLanguage(turnTexts) };
  }
  return null;
}
