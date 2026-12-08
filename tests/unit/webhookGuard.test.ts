import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { Adapters } from '../../src/adapters/index.js';
import { createApp } from '../../src/app.js';

/** Sends only the headers of a 2 MB request. Resolves to the status, or 'waits for the body'. */
async function sendHeaders(signature?: string): Promise<number | string | undefined> {
  const server = createApp({} as Adapters).listen(0);
  try {
    return await new Promise((resolve, reject) => {
      const req = httpRequest({
        port: (server.address() as AddressInfo).port,
        path: '/webhook',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2_000_000, ...(signature && { 'X-Hub-Signature-256': signature }) },
      });
      const done = (result: number | string | undefined) => {
        resolve(result);
        req.destroy();
      };
      req.on('response', (res) => done(res.statusCode));
      req.on('error', reject);
      req.flushHeaders();
      setTimeout(() => done('waits for the body'), 500);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('POST /webhook before the body is read', () => {
  it.each([undefined, 'sha256=deadbeef', 'sha1=abc'])('rejects the signature header %s', async (signature) => {
    expect(await sendHeaders(signature)).toBe(401);
  });

  it('reads the body only when the header looks like a signature', async () => {
    expect(await sendHeaders(`sha256=${'a'.repeat(64)}`)).toBe('waits for the body');
  });
});
