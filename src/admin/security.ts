/**
 * Security pieces of the admin page: signed session cookie, password check, login rate limit,
 * and encryption of the access token Meta gives at Embedded Signup.
 * Keys are derived from META_APP_SECRET, so no extra secret has to be configured.
 * Built on node:crypto only.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
/** All IPs together: stops guessing from many addresses. */
const LOGIN_MAX_TOTAL_FAILURES = 30;
/** Above this many tracked IPs, old entries are dropped first. */
const LOGIN_MAX_TRACKED_IPS = 1000;
export const MIN_ADMIN_PASSWORD = 12;

/**
 * A 32-byte key for one purpose, derived from the app secret. The session key also covers
 * the admin password, so changing the password signs everyone out.
 */
export function deriveKey(appSecret: string, purpose: 'admin-session' | 'token-encryption', password = ''): Buffer {
  const passwordHash = password ? createHash('sha256').update(password, 'utf8').digest('hex') : '';
  return createHmac('sha256', appSecret).update(`wa-agent:${purpose}:${passwordHash}`).digest();
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Compares in constant time; hashing first makes the lengths equal. */
export function passwordMatches(given: string, expected: string): boolean {
  if (expected.length < MIN_ADMIN_PASSWORD) return false;
  const hash = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();
  return sameBytes(hash(given), hash(expected));
}

function sign(key: Buffer, payload: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

/** "<expiry>.<random>.<signature>": nothing secret inside, only proof that we issued it. */
export function createSession(key: Buffer, now: number): string {
  const payload = `${now + SESSION_TTL_MS}.${randomBytes(16).toString('base64url')}`;
  return `${payload}.${sign(key, payload)}`;
}

export function isValidSession(key: Buffer, value: string | undefined, now: number): boolean {
  if (!value) return false;
  const parts = value.split('.');
  if (parts.length !== 3) return false;
  const [expiry, nonce, signature] = parts as [string, string, string];
  const expected = Buffer.from(sign(key, `${expiry}.${nonce}`));
  if (!sameBytes(Buffer.from(signature), expected)) return false;
  const expiresAt = Number(expiry);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

/**
 * Failed logins per IP and for all IPs together; a correct password clears that IP's count.
 * In memory (one server). The map is private state, bounded in size and pruned as it is used.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, readonly number[]>();
  private allFailures: readonly number[] = [];

  constructor(
    private readonly maxFailures = LOGIN_MAX_FAILURES,
    private readonly windowMs = LOGIN_WINDOW_MS,
    private readonly maxTotalFailures = LOGIN_MAX_TOTAL_FAILURES,
  ) {}

  private live(times: readonly number[], now: number): readonly number[] {
    return times.filter((at) => now - at < this.windowMs);
  }

  private minutesLeft(oldest: number, now: number): number {
    return Math.max(1, Math.ceil((oldest + this.windowMs - now) / 60_000));
  }

  /** Minutes to wait, or 0 when a new attempt is allowed. */
  waitMinutes(ip: string, now: number): number {
    const recent = this.live(this.failures.get(ip) ?? [], now);
    if (recent.length >= this.maxFailures) return this.minutesLeft(recent[0] ?? now, now);
    const all = this.live(this.allFailures, now);
    if (all.length >= this.maxTotalFailures) return this.minutesLeft(all[0] ?? now, now);
    return 0;
  }

  recordFailure(ip: string, now: number): void {
    this.allFailures = [...this.live(this.allFailures, now), now];
    const recent = this.live(this.failures.get(ip) ?? [], now);
    this.failures.delete(ip); // re-insert so the map stays ordered oldest -> newest
    this.failures.set(ip, [...recent, now]);
    for (const [key, times] of this.failures) {
      if (this.failures.size <= LOGIN_MAX_TRACKED_IPS && this.live(times, now).length) break;
      this.failures.delete(key);
    }
  }

  clear(ip: string): void {
    this.failures.delete(ip);
  }
}

const SEND_PER_IP = 10;
const SEND_IP_WINDOW_MS = 10 * 60_000;
const SEND_TOTAL = 30;
const SEND_TOTAL_WINDOW_MS = 60 * 60_000;
const SEND_MAX_TRACKED_IPS = 1000;

/**
 * Test messages per IP and for all IPs together. In memory (one server), bounded and pruned.
 * Only messages that are allowed are counted.
 */
export class SendLimiter {
  private readonly sent = new Map<string, readonly number[]>();
  private allSent: readonly number[] = [];

  constructor(
    private readonly perIp = SEND_PER_IP,
    private readonly ipWindowMs = SEND_IP_WINDOW_MS,
    private readonly total = SEND_TOTAL,
    private readonly totalWindowMs = SEND_TOTAL_WINDOW_MS,
  ) {}

  private static wait(times: readonly number[], max: number, windowMs: number, now: number): number {
    if (times.length < max) return 0;
    const oldest = times[times.length - max] ?? now;
    return Math.max(1, Math.ceil((oldest + windowMs - now) / 60_000));
  }

  /** Minutes to wait (nothing counted), or 0 when the message may go (and it is counted). */
  take(ip: string, now: number): number {
    const mine = (this.sent.get(ip) ?? []).filter((at) => now - at < this.ipWindowMs);
    const all = this.allSent.filter((at) => now - at < this.totalWindowMs);
    const wait = Math.max(
      SendLimiter.wait(mine, this.perIp, this.ipWindowMs, now),
      SendLimiter.wait(all, this.total, this.totalWindowMs, now),
    );
    this.allSent = wait ? all : [...all, now];
    this.sent.delete(ip); // re-insert so the map stays ordered oldest -> newest
    this.sent.set(ip, wait ? mine : [...mine, now]);
    for (const [key, times] of this.sent) {
      if (this.sent.size <= SEND_MAX_TRACKED_IPS && times.some((at) => now - at < this.ipWindowMs)) break;
      this.sent.delete(key);
    }
    return wait;
  }
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM: base64 of iv | tag | ciphertext. `boundTo` (the WABA ID) must match when opening. */
export function sealToken(key: Buffer, token: string, boundTo: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(boundTo, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** Throws when the value was changed, sealed with another key or for another WABA. */
export function openToken(key: Buffer, sealed: string, boundTo: string): string {
  const data = Buffer.from(sealed, 'base64');
  if (data.length <= IV_BYTES + TAG_BYTES) throw new Error('sealed token is too short');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(boundTo, 'utf8'));
  decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(data.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
}
