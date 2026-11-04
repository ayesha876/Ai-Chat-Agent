import { describe, expect, it } from 'vitest';
import { computeSignature, verifySignature } from '../../src/webhook/signature.js';

const SECRET = 'test_app_secret_123';
const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');

describe('webhook signature', () => {
  it('accepts a correct sha256 HMAC of the raw body', () => {
    expect(verifySignature(body, computeSignature(body, SECRET), SECRET)).toBe(true);
  });

  it('rejects a signature made with a different secret', () => {
    expect(verifySignature(body, computeSignature(body, 'other_secret'), SECRET)).toBe(false);
  });

  it('rejects when the body was changed after signing', () => {
    const sig = computeSignature(body, SECRET);
    const tampered = Buffer.from(body.toString().replace('[]', '[{}]'));
    expect(verifySignature(tampered, sig, SECRET)).toBe(false);
  });

  it('rejects missing, unprefixed, or wrong-length headers without throwing', () => {
    const hex = computeSignature(body, SECRET).slice('sha256='.length);
    expect(verifySignature(body, undefined, SECRET)).toBe(false);
    expect(verifySignature(body, hex, SECRET)).toBe(false);
    expect(verifySignature(body, 'sha256=abc', SECRET)).toBe(false);
  });

  it('accepts an uppercase hex digest', () => {
    const sig = computeSignature(body, SECRET);
    expect(verifySignature(body, `sha256=${sig.slice(7).toUpperCase()}`, SECRET)).toBe(true);
  });
});
