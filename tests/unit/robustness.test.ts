import { describe, expect, it } from 'vitest';
import { isTransientError } from '../../src/app.js';
import { parseWebhook } from '../../src/webhook/parse.js';
import { stripNulChars } from '../../src/webhook/sanitize.js';
import * as P from '../../simulator/payloads.js';

const ids: P.BusinessIds = { wabaId: '200', phoneNumberId: '100', businessNumber: '923000000000' };

describe('stripNulChars', () => {
  it('removes \\u0000 from nested strings and keys, leaves other values alone', () => {
    const input = { a: 'he\u0000llo', b: ['x\u0000', 1, null, true], ['k\u0000ey']: { c: 'ok' } };
    expect(stripNulChars(input)).toEqual({ a: 'hello', b: ['x', 1, null, true], key: { c: 'ok' } });
  });
});

describe('isTransientError', () => {
  it.each([
    [{ code: 'ECONNREFUSED' }, true],
    [{ code: '08006' }, true], // connection failure
    [{ code: '53300' }, true], // too many connections
    [{ code: '57P01' }, true], // admin shutdown
    [{ code: '40P01' }, true], // deadlock
    [new Error('timeout exceeded when trying to connect'), true],
    [{ code: '22P05' }, false], // untranslatable character
    [{ code: '22008' }, false], // datetime out of range
    [{ code: '23505' }, false], // unique violation
    [new Error('something odd'), false],
  ])('%o -> %s', (err, expected) => {
    expect(isTransientError(err)).toBe(expected);
  });
});

describe('parser hardening', () => {
  it('rejects absurd timestamps that would become an Invalid Date', () => {
    const payload = P.customerText(ids, { from: '92300', name: 'A', body: 'x', timestamp: '9'.repeat(20) });
    const { events, problems } = parseWebhook(payload);
    expect(events).toHaveLength(0);
    expect(problems).toEqual(['skipped malformed customer message']);
  });

  it('skips changes addressed to a different business phone number', () => {
    const payload = P.customerText({ ...ids, phoneNumberId: '999' }, { from: '92300', name: 'A', body: 'x' });
    const { events, problems } = parseWebhook(payload, { phoneNumberId: '100' });
    expect(events).toHaveLength(0);
    expect(problems[0]).toContain('other phone_number_id 999');
    expect(parseWebhook(payload, { phoneNumberId: '999' }).events).toHaveLength(1);
  });
});
