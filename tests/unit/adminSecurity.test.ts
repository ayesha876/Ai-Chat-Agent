import { describe, expect, it } from 'vitest';
import {
  createSession,
  deriveKey,
  isValidSession,
  LoginLimiter,
  SendLimiter,
  openToken,
  passwordMatches,
  SESSION_TTL_MS,
  sealToken,
} from '../../src/admin/security.js';

const sessionKey = deriveKey('app_secret_for_tests', 'admin-session');
const tokenKey = deriveKey('app_secret_for_tests', 'token-encryption');

describe('admin password', () => {
  it('accepts only the exact password', () => {
    expect(passwordMatches('correct horse battery', 'correct horse battery')).toBe(true);
    expect(passwordMatches('correct horse batter', 'correct horse battery')).toBe(false);
    expect(passwordMatches('', 'correct horse battery')).toBe(false);
  });

  it('refuses everything when the configured password is shorter than 12 characters', () => {
    expect(passwordMatches('short', 'short')).toBe(false);
  });
});

describe('admin session cookie', () => {
  it('is valid until it expires', () => {
    const value = createSession(sessionKey, 1_000);
    expect(isValidSession(sessionKey, value, 1_000 + SESSION_TTL_MS - 1)).toBe(true);
    expect(isValidSession(sessionKey, value, 1_000 + SESSION_TTL_MS)).toBe(false);
  });

  it('rejects a changed value or one signed with another key', () => {
    const value = createSession(sessionKey, 1_000);
    const [expiry, nonce, signature] = value.split('.');
    expect(isValidSession(sessionKey, `${Number(expiry) + 99999}.${nonce}.${signature}`, 2_000)).toBe(false);
    expect(isValidSession(deriveKey('other_secret_123', 'admin-session'), value, 2_000)).toBe(false);
    expect(isValidSession(sessionKey, undefined, 2_000)).toBe(false);
    expect(isValidSession(sessionKey, 'garbage', 2_000)).toBe(false);
  });

  it('uses different keys for sessions and token encryption', () => {
    expect(sessionKey.equals(tokenKey)).toBe(false);
  });

  it('signs everyone out when the admin password changes', () => {
    const oldKey = deriveKey('app_secret_for_tests', 'admin-session', 'first-password-123');
    const newKey = deriveKey('app_secret_for_tests', 'admin-session', 'second-password-456');
    expect(isValidSession(newKey, createSession(oldKey, 1_000), 2_000)).toBe(false);
  });
});

describe('login limiter', () => {
  it('blocks an IP after 5 failures for 15 minutes', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 5; i++) {
      expect(limiter.waitMinutes('1.1.1.1', 0)).toBe(0);
      limiter.recordFailure('1.1.1.1', 0);
    }
    expect(limiter.waitMinutes('1.1.1.1', 60_000)).toBe(14);
    expect(limiter.waitMinutes('2.2.2.2', 60_000)).toBe(0);
    expect(limiter.waitMinutes('1.1.1.1', 15 * 60_000)).toBe(0);
  });

  it('blocks everyone after 30 failures from many IPs', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 30; i++) limiter.recordFailure(`10.0.0.${i}`, 0);
    expect(limiter.waitMinutes('192.168.1.1', 1_000)).toBeGreaterThan(0);
    expect(limiter.waitMinutes('192.168.1.1', 15 * 60_000)).toBe(0);
  });

  it('forgets failures after a correct password', () => {
    const limiter = new LoginLimiter(2);
    limiter.recordFailure('ip', 0);
    limiter.recordFailure('ip', 0);
    expect(limiter.waitMinutes('ip', 0)).toBeGreaterThan(0);
    limiter.clear('ip');
    expect(limiter.waitMinutes('ip', 0)).toBe(0);
  });
});

describe('send limiter', () => {
  it('allows 10 messages per IP in 10 minutes', () => {
    const limiter = new SendLimiter();
    for (let i = 0; i < 10; i++) expect(limiter.take('1.1.1.1', 0)).toBe(0);
    expect(limiter.take('1.1.1.1', 60_000)).toBe(9);
    expect(limiter.take('2.2.2.2', 60_000)).toBe(0);
    expect(limiter.take('1.1.1.1', 10 * 60_000)).toBe(0);
  });

  it('allows 30 messages an hour for everyone together', () => {
    const limiter = new SendLimiter();
    for (let i = 0; i < 30; i++) expect(limiter.take(`10.0.0.${i}`, 0)).toBe(0);
    expect(limiter.take('192.168.1.1', 1_000)).toBeGreaterThan(0);
    expect(limiter.take('192.168.1.1', 60 * 60_000)).toBe(0);
  });

  it('does not count a refused message', () => {
    const limiter = new SendLimiter(1, 60_000, 100, 60_000);
    expect(limiter.take('ip', 0)).toBe(0);
    expect(limiter.take('ip', 1)).toBeGreaterThan(0);
    expect(limiter.take('ip', 1)).toBeGreaterThan(0);
    expect(limiter.take('ip', 60_000)).toBe(0);
  });
});

describe('token encryption', () => {
  it('round-trips and never stores the token in plain text', () => {
    const sealed = sealToken(tokenKey, 'EAAG-secret-business-token', '300');
    expect(sealed).not.toContain('EAAG');
    expect(openToken(tokenKey, sealed, '300')).toBe('EAAG-secret-business-token');
    expect(() => openToken(tokenKey, sealed, '301')).toThrow();
  });

  it('fails on a changed value or a different key', () => {
    const sealed = sealToken(tokenKey, 'EAAG-secret-business-token', '300');
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    expect(() => openToken(tokenKey, bytes.toString('base64'), '300')).toThrow();
    expect(() => openToken(deriveKey('other_secret_123', 'token-encryption'), sealed, '300')).toThrow();
  });
});
