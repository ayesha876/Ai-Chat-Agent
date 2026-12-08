/**
 * Meta webhook signature check. Meta sends `X-Hub-Signature-256: sha256=<hex>`,
 * an HMAC-SHA256 of the exact raw request body keyed with the app secret.
 * Must be computed over the raw bytes, never over re-serialized JSON.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'sha256=';

export function computeSignature(rawBody: Buffer | string, appSecret: string): string {
  return PREFIX + createHmac('sha256', appSecret).update(rawBody).digest('hex');
}

/** Cheap check before the body is read: could this header be a signature at all? */
export const isSignatureHeader = (header: string | undefined): boolean => /^sha256=[0-9a-f]{64}$/i.test(header?.trim() ?? '');

export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !header.startsWith(PREFIX)) return false;
  const expected = Buffer.from(computeSignature(rawBody, appSecret), 'utf8');
  const given = Buffer.from(header.trim().toLowerCase(), 'utf8');
  // timingSafeEqual throws on length mismatch, so check first.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
