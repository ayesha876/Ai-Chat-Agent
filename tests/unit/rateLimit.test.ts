import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/core/rateLimit.js';

const T0 = Date.parse('2026-12-08T10:00:00Z');
const hits = (limiter: RateLimiter, sender: string, count: number, at = T0) =>
  Array.from({ length: count }, () => limiter.check(sender, at));

describe('RateLimiter', () => {
  it('allows the limit per sender and stops the next one', () => {
    const limiter = new RateLimiter({ perSender: 3, total: 100 });
    expect(hits(limiter, 'a', 4)).toEqual([null, null, null, 'sender']);
    expect(limiter.check('b', T0)).toBeNull();
  });

  it('allows the sender again after a minute', () => {
    const limiter = new RateLimiter({ perSender: 1, total: 100 });
    hits(limiter, 'a', 1);
    expect(limiter.check('a', T0 + 59_999)).toBe('sender');
    expect(limiter.check('a', T0 + 60_000)).toBeNull();
  });

  it('stops everyone above the total', () => {
    const limiter = new RateLimiter({ perSender: 10, total: 2 });
    expect([limiter.check('a', T0), limiter.check('b', T0), limiter.check('c', T0)]).toEqual([null, null, 'total']);
  });

  it('one sender who floods does not use up the total for the others', () => {
    const limiter = new RateLimiter({ perSender: 2, total: 5 });
    hits(limiter, 'flood', 50);
    expect(limiter.check('b', T0)).toBeNull();
  });
});
