import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AdminGraphError } from '../../src/admin/graphAdmin.js';
import { type AdminConfig, type AdminDeps, registerAdminRoutes } from '../../src/admin/routes.js';
import { deriveKey, openToken } from '../../src/admin/security.js';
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
  secureCookie: false,
};

function setup(overrides: Partial<AdminConfig> = {}, saved: WhatsappAccount[] = []) {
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
  };
  const accounts = {
    save: vi.fn(async (a: WhatsappAccount) => {
      store.unshift(a);
    }),
    latest: vi.fn(async () => store[0] ?? null),
  };
  const deps: AdminDeps = { config: { ...baseConfig, ...overrides }, graph, accounts };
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

describe('admin browser script', () => {
  it('is valid JavaScript and checks the Facebook origin', async () => {
    const { ADMIN_SCRIPT } = await import('../../src/admin/page.js');
    expect(() => new Function(ADMIN_SCRIPT)).not.toThrow();
    const pattern = /\/\^https:\\\/\\\/\(\[a-z0-9-\]\+\\\.\)\*facebook\\\.com\$\//;
    expect(ADMIN_SCRIPT).toMatch(pattern);
    expect(ADMIN_SCRIPT).not.toContain('innerHTML');
  });

  it('is served as JavaScript', async () => {
    const { app } = setup();
    const res = await request(app).get('/admin/whatsapp.js');
    expect(res.headers['content-type']).toContain('javascript');
  });
});
