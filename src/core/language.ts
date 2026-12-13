/**
 * Rough script/language guess, used only to pick the right canned text (e.g. a rule's
 * holding reply) without an LLM call. The AI mirrors language itself via the system prompt.
 */
export type ReplyLanguage = 'english' | 'roman_urdu' | 'urdu';

/** Common Roman Urdu words; two or more (or a high share) means Roman Urdu, not English. */
const ROMAN_URDU = new Set(
  (
    'hai hain ka ki ke ko se mein main mai mujhe mujhy aap ap apka apki kya kia nahi nahin hoga hogi hoon hun ho ' +
    'kar karein karna karni karo kitne kitna kitni kab kahan chahiye bhai bhi aur ya ji jee theek thik acha accha ' +
    'wala wali bata bataiye shukriya hum sakte sakta raha rahi abhi phir lekin tak liye dein diya mera meri mere ' +
    'yeh ye wo woh baat paise wapas jaldi kyun kyu dono taraf kal mil jayega jayegi jayenge sirf karwana karwani batayein'
  ).split(' '),
);

/** One of these is enough: no English sentence has them. */
const ONLY_URDU_RE = /\b(?:chahiye|chahye|mujhe|mujhy)\b/i;

export function detectLanguage(texts: readonly string[]): ReplyLanguage {
  const all = texts.join(' ');
  const urdu = (all.match(/[؀-ۿ]/g) ?? []).length;
  const latin = (all.match(/[A-Za-z]/g) ?? []).length;
  if (urdu > latin) return 'urdu';
  const words = all.toLowerCase().match(/[a-z']+/g) ?? [];
  const roman = words.filter((w) => ROMAN_URDU.has(w)).length;
  return ONLY_URDU_RE.test(all) || roman >= 2 || (words.length > 0 && roman / words.length >= 0.25) ? 'roman_urdu' : 'english';
}

/** For an answer of only details ("8x12, Ali, Lahore"): the language of the customer's earlier messages. */
export function detectChatLanguage(turn: readonly string[], earlier: readonly string[]): ReplyLanguage {
  const language = detectLanguage(turn);
  return language === 'english' && earlier.length > 0 ? detectLanguage(earlier) : language;
}
