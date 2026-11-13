import { describe, expect, it } from 'vitest';
import { WINDOW_CLOSED_CODE, isServiceWindowOpen, statusErrorCodes } from '../../src/core/windows.js';

const now = new Date('2026-11-09T12:00:00Z');
const at = (iso: string) => new Date(iso);

describe('isServiceWindowOpen: plain messages only while the 24h window is open', () => {
  it('open well before expiry', () => {
    expect(isServiceWindowOpen(at('2026-11-10T08:00:00Z'), now, 5)).toBe(true);
  });

  it('closed after expiry', () => {
    expect(isServiceWindowOpen(at('2026-11-09T11:59:00Z'), now, 5)).toBe(false);
  });

  it('closed inside the safety margin (a send could land after expiry)', () => {
    expect(isServiceWindowOpen(at('2026-11-09T12:04:00Z'), now, 5)).toBe(false);
    expect(isServiceWindowOpen(at('2026-11-09T12:06:00Z'), now, 5)).toBe(true);
  });

  it('closed when the customer never wrote (no window)', () => {
    expect(isServiceWindowOpen(null, now, 5)).toBe(false);
  });
});

describe('statusErrorCodes', () => {
  it('reads Meta error codes from a failed status', () => {
    expect(statusErrorCodes([{ code: 131047, title: 'Re-engagement message' }, { code: '131026' }, { title: 'x' }])).toEqual([
      131047, 131026,
    ]);
    expect(WINDOW_CLOSED_CODE).toBe(131047);
  });

  it('is empty for missing or malformed errors', () => {
    expect(statusErrorCodes(undefined)).toEqual([]);
    expect(statusErrorCodes([null, 'x', 5])).toEqual([]);
  });
});
