/**
 * Decides whether a customer turn needs no reply at all ("ok", "thanks", 👍, a sticker
 * after the AI already answered). Deterministic: no LLM call is spent on these.
 */
import type { HistoryMessage } from '../db/repos/messages.js';

export interface NoReplyDecision {
  skip: boolean;
  reason: string;
}

/**
 * Arabic-keyboard letters folded to their Urdu forms (ي→ی, ك→ک, ة/ۃ/ه→ہ, ى→ی), so text typed on
 * an Arabic layout still matches Urdu phrases.
 */
const URDU_FOLD: Record<string, string> = { 'ي': 'ی', 'ى': 'ی', 'ك': 'ک', 'ة': 'ہ', 'ۃ': 'ہ', 'ه': 'ہ' };

/**
 * Lowercase, fold Arabic letter variants, drop diacritics (so a mark inside a word does not
 * split it), emoji, punctuation and extra spaces. Keeps Latin and Urdu letters and digits.
 */
export function normalizeCloser(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFC')
    .replace(/[يىكةۃه]/gu, (c) => URDU_FOLD[c] ?? c)
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Only friendly emoji close a chat; 😡 👎 😢 etc. may be a complaint and get a reply. */
const POSITIVE_EMOJI = new Set([...'👍👌🙏❤♥😊🙂☺😀😁😃😄😍🥰💯✅✔🤝👏🌹💐💖💕😇']);
const EMOJI_RE = /\p{Extended_Pictographic}/gu;

function isFriendlyEmojiOnly(text: string): boolean {
  const emoji = text.match(EMOJI_RE) ?? [];
  return emoji.length > 0 && emoji.every((e) => POSITIVE_EMOJI.has(e));
}

function isCloser(m: HistoryMessage, phrases: ReadonlySet<string>): boolean {
  if (m.type === 'sticker') return true;
  if (m.type !== 'text') return false; // voice notes, images etc. always deserve a reply
  const raw = m.body ?? '';
  if (/[?؟]/u.test(raw)) return false; // "??" is a nudge, not a goodbye
  const n = normalizeCloser(raw);
  if (n === '') return isFriendlyEmojiOnly(raw); // "." or "!!" or 😡 -> reply
  return phrases.has(n);
}

/** A question anywhere in our last message means "ok"/"ji" may be its answer. */
const asksQuestion = (text: string | null) => /[?؟]/u.test(text ?? '');

/**
 * `turn` = customer messages since our last message. `lastBusiness` = our last message
 * (AI or owner), or undefined in a brand-new chat.
 */
export function decideNoReply(
  turn: readonly HistoryMessage[],
  lastBusiness: HistoryMessage | undefined,
  phraseList: readonly string[],
  opts: { orderInProgress?: boolean } = {},
): NoReplyDecision {
  const phrases = new Set(phraseList.map(normalizeCloser));
  if (turn.length === 0) return { skip: true, reason: 'no_new_customer_message' };
  if (!turn.every((m) => isCloser(m, phrases))) return { skip: false, reason: 'needs_reply' };
  if (!lastBusiness) return { skip: false, reason: 'new_chat' }; // "ok" as a first message: greet them
  if (asksQuestion(lastBusiness.body)) return { skip: false, reason: 'answers_our_question' }; // "ok" = yes
  if (opts.orderInProgress) return { skip: false, reason: 'order_in_progress' }; // "ji" may confirm a detail
  return { skip: true, reason: 'closer_only' };
}

/** Splits recent history into the open customer turn and the last business message before it. */
export function currentTurn(history: readonly HistoryMessage[]): {
  turn: HistoryMessage[];
  lastBusiness: HistoryMessage | undefined;
} {
  const lastBusinessIdx = history.findLastIndex((m) => m.sender !== 'customer');
  return {
    turn: history.slice(lastBusinessIdx + 1),
    lastBusiness: lastBusinessIdx >= 0 ? history[lastBusinessIdx] : undefined,
  };
}
