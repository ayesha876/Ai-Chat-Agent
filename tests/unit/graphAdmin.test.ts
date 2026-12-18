import { describe, expect, it, vi } from 'vitest';
import { AdminGraphError, describeGraphError, GraphAdmin } from '../../src/admin/graphAdmin.js';

const APP_SECRET = 'app_secret_value_xyz';
const TOKEN = 'EAAG_TOKEN_VALUE_123';

function client(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift() ?? { status: 200, body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const graph = new GraphAdmin({ baseUrl: 'https://graph.example', version: 'v26.0', appId: '111', appSecret: APP_SECRET, fetchImpl });
  return { graph, calls };
}

describe('GraphAdmin', () => {
  it('exchanges the Embedded Signup code for a token', async () => {
    const { graph, calls } = client([{ status: 200, body: { access_token: TOKEN, token_type: 'bearer' } }]);
    expect(await graph.exchangeCode('the-code-123')).toBe(TOKEN);
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe('/v26.0/oauth/access_token');
    expect(url.searchParams.get('client_id')).toBe('111');
    expect(url.searchParams.get('code')).toBe('the-code-123');
  });

  it('sends the token only in the Authorization header', async () => {
    const { graph, calls } = client([{ status: 200, body: { data: [] } }, { status: 200, body: { success: true } }]);
    await graph.listTemplates('200', TOKEN);
    await graph.subscribeApp('200', TOKEN);
    for (const call of calls) {
      expect(call.url).not.toContain(TOKEN);
      expect((call.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(calls[1]?.url).toBe('https://graph.example/v26.0/200/subscribed_apps');
    expect(calls[1]?.init.method).toBe('POST');
  });

  it('maps phone numbers and templates', async () => {
    const { graph } = client([
      { status: 200, body: { data: [{ id: '9', display_phone_number: '+1 555', verified_name: 'Shop', quality_rating: 'GREEN', status: 'CONNECTED' }] } },
      { status: 200, body: { data: [{ id: '5', name: 'hello', category: 'UTILITY', language: 'en', status: 'APPROVED' }] } },
    ]);
    expect(await graph.listPhoneNumbers('200', TOKEN)).toEqual([
      { id: '9', number: '+1 555', displayName: 'Shop', qualityRating: 'GREEN', status: 'CONNECTED' },
    ]);
    expect(await graph.listTemplates('200', TOKEN)).toEqual([
      { id: '5', name: 'hello', category: 'UTILITY', language: 'en', status: 'APPROVED' },
    ]);
  });

  it('turns a Graph error into a readable message without secrets', async () => {
    const { graph } = client([
      { status: 400, body: { error: { message: `Bad token ${TOKEN} and ${APP_SECRET}`, code: 190 } } },
    ]);
    const err = await graph.listTemplates('200', TOKEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdminGraphError);
    expect((err as Error).message).toBe('Bad token [hidden] and [hidden] (code 190)');
  });

  it('prefers Meta\'s user message', () => {
    const err = describeGraphError(
      { error: { message: 'Invalid parameter', code: 100, error_user_title: 'Name taken', error_user_msg: 'Choose another name' } },
      400,
      [],
    );
    expect(err.message).toBe('Name taken: Choose another name (code 100)');
  });

  it('reports a network failure plainly', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const graph = new GraphAdmin({ baseUrl: 'https://graph.example', version: 'v26.0', appId: '1', appSecret: APP_SECRET, fetchImpl });
    await expect(graph.listPhoneNumbers('1', TOKEN)).rejects.toThrow('Could not reach Meta');
  });

  it('sends a text message from the phone number ID with the token in the header only', async () => {
    const { graph, calls } = client([{ status: 200, body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC123' }] } }]);
    expect(await graph.sendText('900000000000009', TOKEN, '923001234567', 'Hello there')).toEqual({ messageId: 'wamid.ABC123' });
    expect(calls[0]?.url).toBe('https://graph.example/v26.0/900000000000009/messages');
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '923001234567',
      type: 'text',
      text: { preview_url: false, body: 'Hello there' },
    });
  });

  it('keeps the Meta error code when a send fails', async () => {
    const { graph } = client([
      { status: 400, body: { error: { message: '(#131030) Recipient phone number not in allowed list', code: 131030 } } },
    ]);
    const err = await graph.sendText('9', TOKEN, '923001234567', 'Hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdminGraphError);
    expect((err as AdminGraphError).metaCode).toBe(131030);
  });

  it('refuses an answer without a message ID', async () => {
    const { graph } = client([{ status: 200, body: { messages: [] } }]);
    await expect(graph.sendText('9', TOKEN, '923001234567', 'Hi')).rejects.toThrow('Meta did not return a message ID');
  });
});
