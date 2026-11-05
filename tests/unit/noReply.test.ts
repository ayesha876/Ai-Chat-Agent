import { describe, expect, it } from 'vitest';
import { rules } from '../../src/config/rules.js';
import type { HistoryMessage } from '../../src/db/repos/messages.js';
import { currentTurn, decideNoReply, normalizeCloser } from '../../src/core/noReply.js';
import { nextWindow } from '../../src/db/repos/replyJobs.js';

const at = new Date();
const cust = (body: string, type = 'text'): HistoryMessage => ({ sender: 'customer', type, body, media: null, sentAt: at });
const ai = (body: string): HistoryMessage => ({ sender: 'ai', type: 'text', body, media: null, sentAt: at });
const owner = (body: string): HistoryMessage => ({ sender: 'owner', type: 'text', body, media: null, sentAt: at });
const phrases = rules.no_reply.phrases;

describe('normalizeCloser', () => {
  it('lowercases and drops punctuation and emoji, keeps Urdu letters', () => {
    expect(normalizeCloser('  OK!!! 👍 ')).toBe('ok');
    expect(normalizeCloser('Theek hai.')).toBe('theek hai');
    expect(normalizeCloser('شکریہ!')).toBe('شکریہ');
    expect(normalizeCloser('🙏🙏')).toBe('');
  });
});

describe('decideNoReply', () => {
  const answered = ai('Hair oil Rs. 1,450 ka hai.');

  it.each([
    ['ok'],
    ['Thanks!'],
    ['thank you 🙏'],
    ['shukriya'],
    ['theek hai'],
    ['شکریہ'],
    ['ٹھیک ہے'],
    ['👍'],
  ])('"%s" after an answer gets no reply', (text) => {
    expect(decideNoReply([cust(text)], answered, phrases)).toEqual({ skip: true, reason: 'closer_only' });
  });

  it('a sticker after an answer gets no reply; several closers in one turn too', () => {
    expect(decideNoReply([cust('', 'sticker')], answered, phrases).skip).toBe(true);
    expect(decideNoReply([cust('ok'), cust('thanks 👍')], answered, phrases).skip).toBe(true);
  });

  it('"ok" answering OUR question gets a reply (it means yes)', () => {
    expect(decideNoReply([cust('ok')], ai('Order confirm kar doon?'), phrases)).toEqual({
      skip: false,
      reason: 'answers_our_question',
    });
    expect(decideNoReply([cust('جی')], ai('کیا آپ آرڈر کرنا چاہتے ہیں؟'), phrases).skip).toBe(false);
    expect(decideNoReply([cust('ok')], ai('Shall I confirm? 😊'), phrases).skip).toBe(false);
  });

  it('owner questions count too', () => {
    expect(decideNoReply([cust('ok')], owner('Address bhej dein?'), phrases).skip).toBe(false);
  });

  it('anything with real content gets a reply', () => {
    expect(decideNoReply([cust('ok'), cust('COD hai?')], answered, phrases).skip).toBe(false);
    expect(decideNoReply([cust('ok send 2 bottles')], answered, phrases).skip).toBe(false);
    expect(decideNoReply([cust('', 'audio')], answered, phrases).skip).toBe(false); // voice note
    expect(decideNoReply([cust('', 'image')], answered, phrases).skip).toBe(false);
  });

  it('"ok" as the first message of a new chat gets a reply', () => {
    expect(decideNoReply([cust('ok')], undefined, phrases)).toEqual({ skip: false, reason: 'new_chat' });
  });

  it('no new customer message: nothing to answer', () => {
    expect(decideNoReply([], answered, phrases).skip).toBe(true);
  });

  it.each([['??'], ['?'], ['؟'], ['.'], ['!!'], ['😡'], ['👎'], ['😢'], ['ok?'], ['done']])(
    '"%s" after an answer still gets a reply (nudge, complaint, or not a closer)',
    (text) => {
      expect(decideNoReply([cust(text)], answered, phrases).skip).toBe(false);
    },
  );

  it('a question ANYWHERE in our last message means "ok" may be its answer', () => {
    expect(decideNoReply([cust('ok')], ai('Kya aap Lahore se hain? Delivery 2 din.'), phrases).skip).toBe(false);
  });

  it('never skips while an order is being collected', () => {
    expect(decideNoReply([cust('ji')], ai('Theek hai.'), phrases, { orderInProgress: true })).toEqual({
      skip: false,
      reason: 'order_in_progress',
    });
  });
});

describe('nextWindow (debounce rule)', () => {
  const w = { quietSeconds: 4, maxWaitSeconds: 15 };
  const T0 = new Date('2026-11-05T10:00:00.000Z');
  const t = (s: number) => new Date(T0.getTime() + s * 1000);
  const job = (o: Partial<Parameters<typeof nextWindow>[0] & object> = {}) => ({
    firstMessageAt: T0,
    dueAt: t(4),
    claimedAt: null,
    generation: 1,
    claimedGeneration: null,
    ...o,
  });

  it('first message: due after the quiet time', () => {
    expect(nextWindow(null, T0, w)).toEqual({ firstMessageAt: T0, dueAt: t(4) });
  });
  it('same burst: pushed back, capped at max wait', () => {
    expect(nextWindow(job(), t(3), w).dueAt).toEqual(t(7));
    expect(nextWindow(job({ dueAt: t(13) }), t(12), w).dueAt).toEqual(t(15));
  });
  it('first message while the worker is generating starts a new burst', () => {
    expect(nextWindow(job({ claimedAt: t(4), claimedGeneration: 1 }), t(5), w)).toEqual({
      firstMessageAt: t(5),
      dueAt: t(9),
    });
  });
  it('never earlier than the current due time', () => {
    expect(nextWindow(job({ dueAt: t(60) }), t(5), w).dueAt).toEqual(t(60));
  });
});

describe('currentTurn', () => {
  it('returns the customer messages after our last message', () => {
    const h = [cust('price?'), ai('1450'), cust('ok'), cust('aur COD?')];
    const { turn, lastBusiness } = currentTurn(h);
    expect(turn.map((m) => m.body)).toEqual(['ok', 'aur COD?']);
    expect(lastBusiness?.body).toBe('1450');
  });
  it('whole history is the turn in a new chat', () => {
    expect(currentTurn([cust('a'), cust('b')]).turn).toHaveLength(2);
    expect(currentTurn([cust('a')]).lastBusiness).toBeUndefined();
  });
});
