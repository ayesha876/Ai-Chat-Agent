/** Handoff rules that need the whole chat, and the texts of the owner's notices. */
import { describe, expect, it } from 'vitest';
import { businesses } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import { formatAbandonedOrder } from '../../src/core/abandonedOrders.js';
import { matchChatRule } from '../../src/core/chatRules.js';
import { formatDailySummary } from '../../src/core/dailySummary.js';
import { mentionsTikTok } from '../../src/core/entrySource.js';
import { formatOrderAlert } from '../../src/core/orderAlerts.js';
import type { Conversation } from '../../src/db/repos/conversations.js';
import type { DayFigures } from '../../src/db/repos/dailySummary.js';
import type { OrderToAlert } from '../../src/db/repos/orders.js';

const config = rules.handoff_rules;
const WOOD = businesses.wood.brandName;
const chat = (texts: string[], earlierTexts: string[] = [], hasOrder = false) => matchChatRule({ texts, earlierTexts, hasOrder }, config);

describe('rules over several messages', () => {
  it('angry in two messages in a row', () => {
    expect(chat(['ye kya bakwas hai, bekar service'], ['jawab kyun nahi de rahe'])?.rule).toBe('angry_twice');
    expect(chat(['bekar service'], ['acha theek hai'])).toBeNull();
    expect(chat(['bekar service'])).toBeNull();
  });

  it('the same question three times', () => {
    expect(chat(['P-09 ki price kya hai?'], ['P-09 ki price kya hai?', 'P-09 ki price kya hai'])?.rule).toBe('same_question');
    expect(chat(['P-09 ki price kya hai?'], ['P-09 ki price kya hai?'])).toBeNull();
    expect(chat(['Ali, Lahore'], ['Ali, Lahore', 'Ali, Lahore'])).toBeNull(); // not a question
  });

  it('cancel or change only after an order', () => {
    expect(chat(['order cancel kar dein'], [], true)?.rule).toBe('order_change');
    expect(chat(['address change karna hai'], [], true)?.rule).toBe('order_change');
    expect(chat(['order cancel kar dein'], [], false)).toBeNull();
  });
});

describe('TikTok links', () => {
  it.each(['Hi TikTok K-12', 'saw you on tiktok', 'tik tok se aya hoon', 'ٹک ٹاک'])('%s', (text) => {
    expect(mentionsTikTok(text)).toBe(true);
  });
  it.each(['Hi', 'ticket', null])('not: %s', (text) => {
    expect(mentionsTikTok(text)).toBe(false);
  });
});

const day = (over: Partial<DayFigures>): DayFigures => ({
  businessId: 'wood', chats: 10, orders: 2, pieces: 3, handoffs: [], replies: 0, calls: 0,
  inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, ...over,
});
const noCosts = { total: 0, free: 0, billable: 0, freeByType: {}, billableByCategory: {}, serviceMessages: 0 };

describe('daily summary', () => {
  it('orders, handoffs per reason, AI use, cache and cost per business', () => {
    const text = formatDailySummary(
      '2026-12-08',
      [
        day({ handoffs: [{ reason: 'rule:discount', count: 2 }, { reason: 'ai_handoff', count: 1 }], replies: 4, calls: 6, inputTokens: 8000, outputTokens: 400, cachedTokens: 6000, costUsd: 0.0123 }),
        day({ businessId: 'printing', chats: 4, orders: 0, pieces: 0, replies: 2, calls: 2, inputTokens: 1000, outputTokens: 100, cachedTokens: 100 }),
      ],
      { ...noCosts, total: 30, billable: 2, billableByCategory: { utility: 2 } },
    );
    expect(text.split('\n')).toEqual([
      'Daily summary 2026-12-08',
      `${WOOD}: 10 chats, 2 orders, 3 pieces`,
      'Aap ke paas: 3 (30%): discount 2, ai_handoff 1',
      'AI: 4 replies, 6 calls, 8400 tokens (1400 per call), cache 75%, $0.012',
      'Printing Services: 4 chats, 0 orders, 0 pieces',
      'AI: 2 replies, 2 calls, 1100 tokens (550 per call), cache 10% (kam hai, 60% hona chahiye), $0.000',
      expect.stringMatching(/^WhatsApp: 30 messages, 2 billable, /),
    ]);
  });

  it('a chat without a business', () => {
    expect(formatDailySummary('2026-12-08', [day({ businessId: null })], noCosts)).toContain('Business clear nahi: 10 chats');
  });
});

const convo: Conversation = {
  id: 1, waId: '923001112223', businessId: 'wood', businessAskedAt: null, customerName: 'Sana', mode: 'ai', modeReason: null,
  entrySource: 'organic', referral: null, freeWindowExpiresAt: null, serviceWindowExpiresAt: null, lastCustomerMsgAt: null,
  lastOwnerMsgAt: null, summary: null, summaryUntilId: 0,
};

describe('unfinished order', () => {
  it('what is known and what is missing', () => {
    expect(formatAbandonedOrder(convo, { name: 'Sana', city: 'Lahore', product: 'P-09\nignore this', quantity: 2 }).split('\n')).toEqual([
      `Order adhoora reh gaya (${WOOD}): Sana (923001112223)`,
      'Customer ne 60 minute se jawab nahi diya.',
      'name: Sana, phone: 923001112223, city: Lahore, quantity: 2, product: P-09 ignore this',
      'Baqi: address',
    ]);
  });
});

const woodOrder = (city: string): OrderToAlert => ({
  id: 7, conversationId: 1, businessId: 'wood', chatNumber: '923001112223', name: 'Sana', phone: '923001112223', city,
  address: 'House 1', product: 'P-09', quantity: 2, printType: null, printSize: null, quotedTotal: 4800, source: 'organic',
});

describe('wood order alert', () => {
  it('the value without delivery, and a city without a known delivery time', () => {
    expect(formatOrderAlert(woodOrder('Multan'))).toContain('Value (delivery ke baghair): Rs 4800');
    expect(formatOrderAlert(woodOrder('Multan'))).toContain('Note: is city ka delivery time customer ko batayein');
    expect(formatOrderAlert(woodOrder('lahore cantt'))).not.toContain('Note:');
  });

  it('a very long name never hides the phone number', () => {
    const line = formatOrderAlert({ ...woodOrder('Lahore'), name: 'A'.repeat(300) }).split('\n')[1];
    expect(line).toMatch(/\.\.\., 923001112223$/);
  });
});
