import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AdminGraphError } from '../../src/admin/graphAdmin.js';
import { type AdminConfig, type AdminDeps, registerAdminRoutes } from '../../src/admin/routes.js';
import { deriveKey, openToken, sealToken, SendLimiter } from '../../src/admin/security.js';
import { logger } from '../../src/logger.js';
import type { WhatsappAccount } from '../../src/db/repos/whatsappAccounts.js';

const PASSWORD = 'a-long-admin-password';
const ENV_TOKEN = 'ENV_ACCESS_TOKEN_SECRET_VALUE';
const BUSINESS_TOKEN = 'EAAG_BUSINESS_TOKEN_FROM_META';
const APP_SECRET = 'test_app_secret_123';

const baseConfig: AdminConfig = {
  password: PASSWORD,
  appSecret: APP_SECRET,
  appId: '1234567890',
  esConfigId: '9876543210',
  coexistence: false,
  graphVersion: 'v26.0',
  envWabaId: '200000000000001',
  envAccessToken: ENV_TOKEN,
  envPhoneNumberId: '100000000000001',
  secureCookie: false,
};

function setup(overrides: Partial<AdminConfig> = {}, saved: WhatsappAccount[] = [], sendLimiter?: SendLimiter) {
  const store = [...saved];
  const graph = {
    exchangeCode: vi.fn(async () => BUSINESS_TOKEN),
    subscribeApp: vi.fn(async () => undefined),
    listPhoneNumbers: vi.fn(async () => [
      { id: '1', number: '+1 555-645-8245', displayName: 'Test Number', qualityRating: 'GREEN', status: 'CONNECTED' },
    ]),
    listTemplates: vi.fn(async () => [
      { id: '5', name: 'hello_world', category: 'UTILITY', language: 'en_US', status: 'APPROVED' },
    ]),
    createTemplate: vi.fn(async () => ({ id: '77', status: 'PENDING' })),
    sendText: vi.fn(async () => ({ messageId: 'wamid.TEST123' })),
  };
  const accounts = {
    save: vi.fn(async (a: WhatsappAccount) => {
      store.unshift(a);
    }),
    latest: vi.fn(async () => store[0] ?? null),
  };
  const deps: AdminDeps = { config: { ...baseConfig, ...overrides }, graph, accounts, sendLimiter };
  const app = express();
  registerAdminRoutes(app, deps);
  return { app, graph, accounts, store };
}

async function login(app: express.Express): Promise<{ cookie: string; origin: string }> {
  const agent = request(app);
  const res = await agent.post('/admin/login').set('Origin', 'http://localhost').set('Host', 'localhost').type('form').send({ password: PASSWORD });
  expect(res.status).toBe(303);
  const cookie = String(res.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
  return { cookie, origin: 'http://localhost' };
}

function noSecrets(text: string): void {
  for (const secret of [PASSWORD, ENV_TOKEN, BUSINESS_TOKEN, APP_SECRET]) expect(text).not.toContain(secret);
}

describe('admin page access', () => {
  it('is off when ADMIN_PASSWORD is shorter than 12 characters', async () => {
    const { app } = setup({ password: 'short' });
    expect((await request(app).get('/admin/whatsapp')).status).toBe(404);
  });

  it('shows the login form without a session, with no secrets', async () => {
    const { app } = setup();
    const res = await request(app).get('/admin/whatsapp');
    expect(res.status).toBe(200);
    expect(res.text).toContain('type="password"');
    expect(res.headers['cache-control']).toBe('no-store');
    noSecrets(res.text);
  });

  it('sets an httpOnly SameSite=Strict cookie on login, Secure over HTTPS', async () => {
    const { app } = setup({ secureCookie: true });
    const res = await request(app)
      .post('/admin/login')
      .set('Host', 'localhost')
      .set('Origin', 'http://localhost')
      .type('form')
      .send({ password: PASSWORD });
    const cookie = String(res.headers['set-cookie']?.[0]);
    expect(cookie).toMatch(/^__Host-wa_admin=/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Secure');
    noSecrets(cookie);
  });

  it('rejects a wrong password and blocks after 5 failures', async () => {
    const { app } = setup();
    for (let i = 0; i < 5; i++) {
      const res = await request(app).post('/admin/login').set('Host', 'localhost').set('Origin', 'http://localhost').type('form').send({ password: 'wrong-password-123' });
      expect(res.status).toBe(401);
    }
    const blocked = await request(app).post('/admin/login').set('Host', 'localhost').set('Origin', 'http://localhost').type('form').send({ password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toContain('Too many attempts');
  });

  it('refuses a login posted from another site', async () => {
    const { app } = setup();
    const res = await request(app).post('/admin/login').set('Host', 'localhost').set('Origin', 'https://evil.example').type('form').send({ password: PASSWORD });
    expect(res.status).toBe(403);
  });

  it('shows the page after login with app and config IDs but no secrets', async () => {
    const { app } = setup({ coexistence: true });
    const { cookie } = await login(app);
    const res = await request(app).get('/admin/whatsapp').set('Cookie', cookie);
    expect(res.text).toContain('Connect WhatsApp Business');
    expect(res.text).toContain('data-app-id="1234567890"');
    expect(res.text).toContain('data-feature-type="whatsapp_business_app_onboarding"');
    expect(res.headers['content-security-policy']).toContain('https://connect.facebook.net');
    noSecrets(res.text);
  });

  it('API calls need a session', async () => {
    const { app } = setup();
    expect((await request(app).get('/admin/whatsapp/data')).status).toBe(401);
  });
});

describe('admin data', () => {
  it('lists phone numbers and templates of the env WABA before any connection', async () => {
    const { app, graph } = setup();
    const { cookie } = await login(app);
    const res = await request(app).get('/admin/whatsapp/data').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.wabaId).toBe('200000000000001');
    expect(res.body.phoneNumbers.rows[0].qualityRating).toBe('GREEN');
    expect(res.body.templates.rows[0].name).toBe('hello_world');
    expect(graph.listPhoneNumbers).toHaveBeenCalledWith('200000000000001', ENV_TOKEN);
    noSecrets(JSON.stringify(res.body));
  });

  it('shows a Graph error for one list and still loads the other', async () => {
    const { app, graph } = setup();
    graph.listTemplates.mockRejectedValueOnce(new AdminGraphError('Missing permission (code 10)', 403, 10));
    const { cookie } = await login(app);
    const res = await request(app).get('/admin/whatsapp/data').set('Cookie', cookie);
    expect(res.body.templates).toEqual({ error: 'Missing permission (code 10)' });
    expect(res.body.phoneNumbers.rows).toHaveLength(1);
  });
});

describe('connect with Embedded Signup', () => {
  it('swaps the code, subscribes the app and saves the token encrypted', async () => {
    const { app, graph, accounts, store } = setup({ coexistence: true });
    const { cookie, origin } = await login(app);
    const res = await request(app)
      .post('/admin/whatsapp/connect')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ code: 'short-lived-code-123', wabaId: '300000000000003', phoneNumberId: '400000000000004' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, wabaId: '300000000000003', phoneNumberId: '400000000000004' });
    expect(graph.exchangeCode).toHaveBeenCalledWith('short-lived-code-123');
    expect(graph.subscribeApp).toHaveBeenCalledWith('300000000000003', BUSINESS_TOKEN);
    expect(accounts.save).toHaveBeenCalledTimes(1);
    const saved = store[0];
    expect(saved?.accessTokenEnc).not.toContain(BUSINESS_TOKEN);
    expect(openToken(deriveKey(APP_SECRET, 'token-encryption'), saved?.accessTokenEnc ?? '', '300000000000003')).toBe(BUSINESS_TOKEN);
    expect(saved?.featureType).toBe('whatsapp_business_app_onboarding');
    noSecrets(JSON.stringify(res.body));

    // The page now uses the connected WABA with its own token.
    const data = await request(app).get('/admin/whatsapp/data').set('Cookie', cookie);
    expect(data.body.wabaId).toBe('300000000000003');
    expect(graph.listTemplates).toHaveBeenLastCalledWith('300000000000003', BUSINESS_TOKEN);
  });

  it('reports a failed subscription but keeps the connection', async () => {
    const { app, graph, store } = setup();
    graph.subscribeApp.mockRejectedValueOnce(new AdminGraphError('Permission denied (code 200)', 403, 200));
    const { cookie, origin } = await login(app);
    const res = await request(app)
      .post('/admin/whatsapp/connect')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ code: 'short-lived-code-123', wabaId: '300000000000003' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('subscribing the app');
    expect(store[0]?.subscribed).toBe(false);
  });

  it('shows a clear message when the code exchange fails', async () => {
    const { app, graph, accounts } = setup();
    graph.exchangeCode.mockRejectedValueOnce(new AdminGraphError('Invalid verification code format. (code 100)', 400, 100));
    const { cookie, origin } = await login(app);
    const res = await request(app)
      .post('/admin/whatsapp/connect')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ code: 'short-lived-code-123', wabaId: '300000000000003' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid verification code format. (code 100)');
    expect(accounts.save).not.toHaveBeenCalled();
  });

  it('refuses a connect request from another site or with bad IDs', async () => {
    const { app, graph } = setup();
    const { cookie, origin } = await login(app);
    const evil = await request(app)
      .post('/admin/whatsapp/connect')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', 'https://evil.example')
      .send({ code: 'short-lived-code-123', wabaId: '300000000000003' });
    expect(evil.status).toBe(403);
    const bad = await request(app)
      .post('/admin/whatsapp/connect')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ code: 'short-lived-code-123', wabaId: '12ab' });
    expect(bad.status).toBe(400);
    expect(graph.exchangeCode).not.toHaveBeenCalled();
  });
});

describe('create template', () => {
  it('refuses when the saved connection cannot be read, instead of using the test account', async () => {
    const unreadable = { wabaId: '300000000000003', phoneNumberId: null, accessTokenEnc: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', featureType: '', subscribed: true };
    const { app, graph } = setup({}, [unreadable]);
    const { cookie, origin } = await login(app);
    const res = await request(app)
      .post('/admin/whatsapp/templates')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ name: 'order_ready', category: 'UTILITY', language: 'en', body: 'Your order is ready.' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Connect again');
    expect(graph.createTemplate).not.toHaveBeenCalled();
  });

  it('sends the template and returns it as PENDING', async () => {
    const { app, graph } = setup();
    const { cookie, origin } = await login(app);
    const res = await request(app)
      .post('/admin/whatsapp/templates')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ name: 'order_ready', category: 'UTILITY', language: 'en', body: 'Hi {{1}}, your order is ready.', examples: ['Sara'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: '77', name: 'order_ready', category: 'UTILITY', language: 'en', status: 'PENDING' });
    expect(graph.createTemplate).toHaveBeenCalledWith('200000000000001', ENV_TOKEN, {
      name: 'order_ready',
      category: 'UTILITY',
      language: 'en',
      components: [{ type: 'BODY', text: 'Hi {{1}}, your order is ready.', example: { body_text: [['Sara']] } }],
    });
  });

  it('shows form mistakes without calling Meta, and Meta errors in plain words', async () => {
    const { app, graph } = setup();
    const { cookie, origin } = await login(app);
    const bad = await request(app)
      .post('/admin/whatsapp/templates')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ name: 'Bad Name', category: 'UTILITY', language: 'en', body: 'Hi' });
    expect(bad.status).toBe(400);
    expect(graph.createTemplate).not.toHaveBeenCalled();

    graph.createTemplate.mockRejectedValueOnce(new AdminGraphError('Template name already exists (code 100)', 400, 100));
    const dup = await request(app)
      .post('/admin/whatsapp/templates')
      .set('Cookie', cookie)
      .set('Host', 'localhost')
      .set('Origin', origin)
      .send({ name: 'order_ready', category: 'UTILITY', language: 'en', body: 'Your order is ready.' });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toBe('Template name already exists (code 100)');
  });
});

function postSend(app: express.Express, cookie: string, body: unknown, origin = 'http://localhost') {
  return request(app).post('/admin/whatsapp/send').set('Cookie', cookie).set('Host', 'localhost').set('Origin', origin).send(body as object);
}

describe('send test message', () => {
  const TEXT = 'Your order #12 is ready for pickup.';

  it('sends from the env phone number and returns the message ID', async () => {
    const { app, graph } = setup();
    const { cookie } = await login(app);
    const info = vi.spyOn(logger, 'info');
    const res = await postSend(app, cookie, { to: '923001234567', text: `  ${TEXT}  ` });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, messageId: 'wamid.TEST123' });
    expect(graph.sendText).toHaveBeenCalledWith('100000000000001', ENV_TOKEN, '923001234567', TEXT);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain('***4567');
    expect(logged).not.toContain('923001234567');
    expect(logged).not.toContain(TEXT);
    noSecrets(JSON.stringify(res.body));
    info.mockRestore();
  });

  it('uses the connected phone number and its token', async () => {
    const key = deriveKey(APP_SECRET, 'token-encryption');
    const wabaId = '300000000000003';
    const connected = { wabaId, phoneNumberId: '400000000000004', accessTokenEnc: sealToken(key, BUSINESS_TOKEN, wabaId), featureType: '', subscribed: true };
    const { app, graph } = setup({}, [connected]);
    const { cookie } = await login(app);
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).status).toBe(200);
    expect(graph.sendText).toHaveBeenCalledWith('400000000000004', BUSINESS_TOKEN, '923001234567', TEXT);
  });

  it('refuses when the connected account has no phone number ID or cannot be read', async () => {
    const key = deriveKey(APP_SECRET, 'token-encryption');
    const wabaId = '300000000000003';
    const noPhone = { wabaId, phoneNumberId: null, accessTokenEnc: sealToken(key, BUSINESS_TOKEN, wabaId), featureType: '', subscribed: true };
    const first = setup({}, [noPhone]);
    const a = await login(first.app);
    const res1 = await postSend(first.app, a.cookie, { to: '923001234567', text: TEXT });
    expect(res1.status).toBe(409);
    expect(res1.body.error).toContain('phone number ID');

    const unreadable = { ...noPhone, phoneNumberId: '400000000000004', accessTokenEnc: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    const second = setup({}, [unreadable]);
    const b = await login(second.app);
    const res2 = await postSend(second.app, b.cookie, { to: '923001234567', text: TEXT });
    expect(res2.status).toBe(409);
    expect(first.graph.sendText).not.toHaveBeenCalled();
    expect(second.graph.sendText).not.toHaveBeenCalled();
  });

  it('needs a session and the same origin', async () => {
    const { app, graph } = setup();
    expect((await postSend(app, '', { to: '923001234567', text: TEXT })).status).toBe(401);
    const { cookie } = await login(app);
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT }, 'https://evil.example')).status).toBe(403);
    expect(graph.sendText).not.toHaveBeenCalled();
  });

  it('checks the number and the text before calling Meta', async () => {
    const { app, graph } = setup();
    const { cookie } = await login(app);
    for (const body of [
      { to: '+923001234567', text: TEXT },
      { to: '03001234567', text: TEXT },
      { to: '1234567', text: TEXT },
      { to: '1234567890123456', text: TEXT },
      { to: '923001234567', text: '   ' },
      { to: '923001234567', text: 'x'.repeat(1001) },
      { to: '923001234567' },
    ]) {
      const res = await postSend(app, cookie, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBeTruthy();
    }
    expect((await postSend(app, cookie, { to: '923001234567', text: 'x'.repeat(1000) })).status).toBe(200);
    expect(graph.sendText).toHaveBeenCalledTimes(1);
  });

  it('explains Meta errors in plain words', async () => {
    const { app, graph } = setup();
    const { cookie } = await login(app);
    graph.sendText.mockRejectedValueOnce(new AdminGraphError('(#131030) Recipient phone number not in allowed list (code 131030)', 400, 131030));
    const notAllowed = await postSend(app, cookie, { to: '923001234567', text: TEXT });
    expect(notAllowed.status).toBe(400);
    expect(notAllowed.body.error).toContain('allowed list');
    expect(notAllowed.body.error).toContain('API Setup');

    graph.sendText.mockRejectedValueOnce(new AdminGraphError('Message failed to send (code 131047)', 400, 131047));
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).body.error).toContain('24 hours');

    graph.sendText.mockRejectedValueOnce(new AdminGraphError('Session has expired (code 190)', 400, 190));
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).body.error).toContain('access token');

    graph.sendText.mockRejectedValueOnce(new AdminGraphError('Something else (code 100)', 400, 100));
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).body.error).toBe('Something else (code 100)');
  });

  it('stops sending after the rate limit', async () => {
    const { app, graph } = setup({}, [], new SendLimiter(2, 60_000, 100, 60_000));
    const { cookie } = await login(app);
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).status).toBe(200);
    expect((await postSend(app, cookie, { to: '923001234567', text: TEXT })).status).toBe(200);
    const limited = await postSend(app, cookie, { to: '923001234567', text: TEXT });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toContain('minute');
    expect(graph.sendText).toHaveBeenCalledTimes(2);
  });
});

describe('admin browser script', () => {
  it('is valid JavaScript and checks the Facebook origin', async () => {
    const { ADMIN_SCRIPT } = await import('../../src/admin/page.js');
    expect(() => new Function(ADMIN_SCRIPT)).not.toThrow();
    const pattern = /\/\^https:\\\/\\\/\(\[a-z0-9-\]\+\\\.\)\*facebook\\\.com\$\//;
    expect(ADMIN_SCRIPT).toMatch(pattern);
    expect(ADMIN_SCRIPT).not.toContain('innerHTML');
    expect(ADMIN_SCRIPT).toContain('/admin/whatsapp/send');
  });

  it('shows the send form on the page', async () => {
    const { app } = setup();
    const { cookie } = await login(app);
    const res = await request(app).get('/admin/whatsapp').set('Cookie', cookie);
    expect(res.text).toContain('Send test message');
    expect(res.text).toContain('id="s-to"');
    expect(res.text).toContain('maxlength="1000"');
  });

  it('is served as JavaScript', async () => {
    const { app } = setup();
    const res = await request(app).get('/admin/whatsapp.js');
    expect(res.headers['content-type']).toContain('javascript');
  });
});
