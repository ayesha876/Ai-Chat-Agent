import { describe, expect, it } from 'vitest';
import { rules } from '../../src/config/rules.js';
import { beginSend, isInFlight } from '../../src/core/inflight.js';
import { detectChatLanguage, detectLanguage } from '../../src/core/language.js';
import { matchHandoffRule } from '../../src/core/ruleEngine.js';

const R = rules.handoff_rules.rules;
const rule = (...texts: string[]) => matchHandoffRule(texts, R)?.rule ?? null;

describe('matchHandoffRule (rules.yaml handoff_rules)', () => {
  it.each([
    ['I want to talk to a human', 'human_request'],
    ['Owner se baat karwa dein', 'human_request'],
    ['mujhe kisi insaan se baat karni hai', 'human_request'],
    ['مالک سے بات کروائیں', 'human_request'],
    ['please call me', 'human_request'],
    ['I want a REFUND!!', 'refund'],
    ['mere paise wapas karo', 'refund'],
    ['پیسے واپس کریں', 'refund'],
    ['ye fraud hai', 'complaint'],
    ['Bakwas product, dhoka diya', 'complaint'],
    ['مجھے شکایت ہے', 'complaint'],
    ['wholesale rate kya hai?', 'wholesale'],
    ['I am a reseller', 'wholesale'],
    ['tray toot gayi hai', 'complaint'],
    ['box mein crack hai', 'complaint'],
    ['item damage hai', 'complaint'],
    ['ٹوٹ گیا ہے', 'complaint'],
    ['mujhe ye return karna hai', 'return'],
    ['I want to return this tray', 'return'],
    ['ye wapas karna hai', 'return'],
    ['size exchange kar dein', 'return'],
    ['واپس کرنا ہے', 'return'],
  ])('"%s" -> %s', (text, expected) => {
    expect(rule(text)).toBe(expected);
  });

  it.each([
    ['are you a human?'], // the AI answers this honestly (prompt), it is not a handoff
    ['kya aap insaan hain?'],
    ['hair oil ki price?'],
    ['refunded already, thanks'], // whole words only
    ['bulkhead'],
    ['I will call you later'],
    ['return policy kya hai?'], // a policy question is answered (or handed off) by the AI
    ['exchange policy?'],
    [''],
  ])('"%s" does not match', (text) => {
    expect(rule(text)).toBeNull();
  });

  it('checks every message of the turn and reports the phrase and language', () => {
    expect(matchHandoffRule(['salam', 'price?', 'refund chahiye'], R)).toEqual({
      rule: 'refund',
      reason: 'Customer wants a refund',
      phrase: 'refund',
      language: 'roman_urdu',
    });
  });

  it.each([
    ['دھوكہ ہوا ہے', 'complaint'], // Arabic-keyboard ك instead of Urdu ک
    ['پيسے واپس کريں', 'refund'], // Arabic ي instead of Urdu ی
    ['شِکایت ہے', 'complaint'], // diacritic inside the word
    ['paisa wapas karo', 'refund'],
    ['bottle broken aayi hai', 'complaint'],
    ['wrong item bheja', 'complaint'],
    ['order cancel kar dein', 'refund'],
    ['can I talk to a real person', 'human_request'],
  ])('"%s" -> %s (keyboard variants, diacritics, extra phrases)', (text, expected) => {
    expect(rule(text)).toBe(expected);
  });

  it('"unless": a refund POLICY question is not a refund request', () => {
    expect(rule('What is your refund policy?')).toBeNull();
    expect(rule('refund policy kya hai')).toBeNull();
    expect(rule('ریفنڈ پالیسی کیا ہے؟')).toBeNull();
    // ...but a policy question in one message does not hide a real request in another.
    expect(rule('refund policy?', 'mujhe refund chahiye')).toBe('refund');
  });

  it('first rule in rules.yaml order wins', () => {
    expect(rule('fraud! refund do')).toBe('refund'); // refund is listed before complaint
  });
});

describe('detectChatLanguage: an answer of only details', () => {
  it.each([
    ['roman_urdu', ['8x12, Ali, Lahore'], ['20 trays chahiye']],
    ['urdu', ['Ali, Lahore'], ['مجھے بیس ٹرے چاہیے']],
    ['english', ['Ali, Lahore'], ['I need 20 trays']],
    ['roman_urdu', ['mujhe total batayein'], ['I need 20 trays']],
  ] as const)('%s', (language, turn, earlier) => {
    expect(detectChatLanguage(turn, earlier)).toBe(language);
  });

  it('"chahiye" is enough between product codes', () => {
    expect(detectLanguage(['P-01 7 pieces, P-02 7 pieces, K-12 7 pieces chahiye'])).toBe('roman_urdu');
  });
});

describe('detectLanguage (for canned replies)', () => {
  it.each(['20 PVC cards chahiye, dono taraf UV print', 'Kal tak urgent 5 mugs mil jayenge?'])(
    'Roman Urdu with many English product words: %s',
    (text) => expect(detectLanguage([text])).toBe('roman_urdu'),
  );

  it.each([
    [['I want a refund please'], 'english'],
    [['mujhe refund chahiye'], 'roman_urdu'],
    [['Bhai paise wapas karo'], 'roman_urdu'],
    [['مجھے ریفنڈ چاہیے'], 'urdu'],
    [['Refund کب ملے گا؟'], 'urdu'],
    [[''], 'english'],
  ] as const)('%j -> %s', (texts, lang) => {
    expect(detectLanguage(texts)).toBe(lang);
  });
});

describe('holding replies (rules.yaml)', () => {
  it('exist for every language and never mention the owner or a transfer', () => {
    for (const text of Object.values(rules.handoff_rules.holding_replies)) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text.toLowerCase()).not.toMatch(/owner|agent|transfer|human|malik|مالک/);
    }
  });
});

describe('in-flight AI sends (echo race guard)', () => {
  it('marks a text as ours while it is being sent, per customer, and clears it after', () => {
    const end = beginSend('923001112223', 'Ji, 1450 ka hai.');
    expect(isInFlight('923001112223', 'Ji, 1450 ka hai.')).toBe(true);
    expect(isInFlight('923009999999', 'Ji, 1450 ka hai.')).toBe(false);
    expect(isInFlight('923001112223', 'something else')).toBe(false);
    end();
    end(); // idempotent
    expect(isInFlight('923001112223', 'Ji, 1450 ka hai.')).toBe(false);
  });

  it('ignores whitespace differences WhatsApp may introduce in the echo', () => {
    const end = beginSend('923001112225', 'Ji,  1450 ka hai.\n');
    expect(isInFlight('923001112225', ' Ji, 1450 ka hai.')).toBe(true);
    end();
  });

  it('two identical sends in flight: still ours until both finish', () => {
    const a = beginSend('923001112224', 'ok');
    const b = beginSend('923001112224', 'ok');
    a();
    expect(isInFlight('923001112224', 'ok')).toBe(true);
    b();
    expect(isInFlight('923001112224', 'ok')).toBe(false);
  });
});
