import { describe, expect, it, vi } from 'vitest';
import { GraphApiError, GraphMessagingProvider } from '../../src/adapters/messaging/graphClient.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeClient(responses: Response[]) {
  const fetchImpl = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next;
  });
  const sleep = vi.fn(async () => undefined);
  const client = new GraphMessagingProvider({
    baseUrl: 'http://graph.test/',
    version: 'v26.0',
    phoneNumberId: '123',
    accessToken: 'tok',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep,
  });
  return { client, fetchImpl, sleep };
}

const OK = { messaging_product: 'whatsapp', contacts: [{ input: '92300', wa_id: '92300' }], messages: [{ id: 'wamid.OUT' }] };

describe('GraphMessagingProvider', () => {
  it('sends a text message in Cloud API format and returns the wamid', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(200, OK)]);
    await expect(client.sendText('92300', 'hello', 'wamid.IN')).resolves.toEqual({ wamid: 'wamid.OUT' });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://graph.test/v26.0/123/messages');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '92300',
      type: 'text',
      text: { preview_url: false, body: 'hello' },
      context: { message_id: 'wamid.IN' },
    });
  });

  it('sends read receipt + typing indicator in one call', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(200, { success: true })]);
    await client.markReadWithTyping('wamid.IN');
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.IN',
      typing_indicator: { type: 'text' },
    });
  });

  it('sends a template with body parameters', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(200, OK)]);
    await client.sendTemplate('92300', 'order_confirmation', 'en', ['Ali', '2']);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).template).toEqual({
      name: 'order_confirmation',
      language: { code: 'en' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ali' }, { type: 'text', text: '2' }] }],
    });
  });

  it('send: retries rate-limit rejections with backoff, then succeeds', async () => {
    const { client, fetchImpl, sleep } = makeClient([
      jsonResponse(429, { error: { message: 'too many', code: 80007 } }),
      jsonResponse(400, { error: { message: 'rate limit', code: 130429 } }),
      jsonResponse(200, OK),
    ]);
    await expect(client.sendText('92300', 'hi')).resolves.toEqual({ wamid: 'wamid.OUT' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('send: does NOT retry a 5xx (Meta may already have delivered it -> duplicate risk)', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(500, { error: { message: 'boom', code: 2 } })]);
    await expect(client.sendText('92300', 'hi')).rejects.toMatchObject({ httpStatus: 500, temporary: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('send: does NOT retry a timeout or reset connection', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    for (const failure of [timeout, reset]) {
      const fetchImpl = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(jsonResponse(200, OK));
      const client = new GraphMessagingProvider({
        baseUrl: 'http://graph.test',
        version: 'v26.0',
        phoneNumberId: '1',
        accessToken: 't',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        sleep: async () => undefined,
      });
      await expect(client.sendText('92300', 'hi')).rejects.toBe(failure);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('send: retries when the connection was refused (nothing was sent)', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const fetchImpl = vi.fn().mockRejectedValueOnce(refused).mockResolvedValueOnce(jsonResponse(200, OK));
    const client = new GraphMessagingProvider({
      baseUrl: 'http://graph.test',
      version: 'v26.0',
      phoneNumberId: '1',
      accessToken: 't',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    await expect(client.sendText('92300', 'hi')).resolves.toEqual({ wamid: 'wamid.OUT' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('read+typing (idempotent): retries 5xx', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(503, {}), jsonResponse(200, { success: true })]);
    await expect(client.markReadWithTyping('wamid.IN')).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry permanent errors (e.g. invalid recipient)', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(400, { error: { message: 'Invalid parameter', code: 100 } })]);
    const err = await client.sendText('92300', 'hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphApiError);
    expect(err).toMatchObject({ httpStatus: 400, metaCode: 100, rejectedBeforeSend: false, temporary: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up after max attempts', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(429, {}), jsonResponse(429, {}), jsonResponse(429, {})]);
    await expect(client.sendText('92300', 'hi')).rejects.toMatchObject({ httpStatus: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('errors if a send response has no message id', async () => {
    const { client } = makeClient([jsonResponse(200, { messages: [] })]);
    await expect(client.sendText('92300', 'hi')).rejects.toThrow('no message id');
  });
});
