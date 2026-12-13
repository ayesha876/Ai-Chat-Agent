import { describe, expect, it } from 'vitest';
import type { AgentDecision } from '../../src/core/agentOutput.js';
import { orderCheck } from '../../src/core/orderConfirm.js';

const saved = { name: 'Ali', phone: '923337654321', city: 'Lahore', address: 'House 21', product: 'P-09 18x18', quantity: 2 };
const done = (quantity = 2): AgentDecision => ({ reply: 'Order note ho gaya hai.', action: 'order_complete', order: { ...saved, quantity } });
const turn = (text: string, over: object = {}) => orderCheck({ texts: [text], saved, detailsKnown: true, hasRecentOrder: false, ...over });

describe('an order is only complete after the customer confirmed it', () => {
  it('refuses when this message gave the last details', () => {
    const check = turn('2 chahiye. Ali, 0333 7654321, Lahore, House 21', { saved: null, detailsKnown: false });
    expect(check.problem(done())).toContain('not confirmed');
  });

  it('refuses when the message changes the quantity', () => {
    expect(turn('haan lekin 3 kar dein').problem(done(3))).toContain('not confirmed');
  });

  it.each(['hn', 'Ji confirm', 'haan bhej dein', 'yes please confirm my order'])('accepts a yes to the repeated order: %s', (text) => {
    expect(turn(text).problem(done())).toBeNull();
  });

  it('never refuses a normal reply', () => {
    expect(turn('Lahore', { detailsKnown: false }).problem({ reply: 'Ji', action: 'reply' })).toBeNull();
  });
});

describe('one confirmation makes one order', () => {
  const after = { saved: null, detailsKnown: false, hasRecentOrder: true };

  it.each(['hn', 'ok', 'shukriya bhai', '👍'])('"%s" after a noted order is only a reply', (text) => {
    const check = turn(text, after);
    expect(check.isRepeat).toBe(true);
    expect(check.settle(done())).toEqual({ reply: 'Order note ho gaya hai.', action: 'reply' });
  });

  it('a new order after a noted one still counts', () => {
    expect(turn('ek aur P-10 chahiye', after).isRepeat).toBe(false);
    expect(turn('hn', { hasRecentOrder: true }).isRepeat).toBe(false); // a second order is waiting for its yes
    expect(turn('hn', { hasRecentOrder: true }).settle(done())).toEqual(done());
  });

  it('a handoff stays a handoff', () => {
    const handoff: AgentDecision = { reply: 'Ek minute', action: 'handoff', handoffReason: 'asks for the owner' };
    expect(turn('ok', after).settle(handoff)).toEqual(handoff);
  });
});
