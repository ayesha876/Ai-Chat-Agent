/**
 * /admin/whatsapp: password-protected page for the WhatsApp Business connection.
 *   GET  /admin/whatsapp            login form or the page
 *   GET  /admin/whatsapp.js         page script (no inline script, strict CSP)
 *   POST /admin/login, /admin/logout
 *   GET  /admin/whatsapp/data       phone numbers + templates of the active WABA
 *   POST /admin/whatsapp/connect    Embedded Signup: code -> token, save, subscribe app
 *   POST /admin/whatsapp/templates  create a template (PENDING until Meta reviews it)
 *   POST /admin/whatsapp/send       send a test text message from the active phone number
 * The active WABA is the last one connected here; before that, META_WABA_ID with META_ACCESS_TOKEN
 * (and META_PHONE_NUMBER_ID for sending).
 * META_WABA_ID itself is never changed. Tokens never leave the server.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { WhatsappAccountsRepo } from '../db/repos/whatsappAccounts.js';
import { cleanError, logger, maskPhone } from '../logger.js';
import { AdminGraphError, type GraphAdmin } from './graphAdmin.js';
import { ADMIN_SCRIPT, adminPage, loginPage } from './page.js';
import {
  createSession,
  deriveKey,
  isValidSession,
  LoginLimiter,
  MIN_ADMIN_PASSWORD,
  openToken,
  passwordMatches,
  SESSION_TTL_MS,
  sealToken,
  SendLimiter,
} from './security.js';
import { checkTemplate } from './templates.js';

export const COEXISTENCE_FEATURE = 'whatsapp_business_app_onboarding';

export interface AdminConfig {
  password: string;
  appSecret: string;
  appId: string;
  esConfigId: string;
  coexistence: boolean;
  graphVersion: string;
  envWabaId: string;
  envAccessToken: string;
  envPhoneNumberId: string;
  /** Always mark the cookie Secure. Otherwise it is Secure whenever the request came over HTTPS. */
  secureCookie: boolean;
}

export interface AdminDeps {
  config: AdminConfig;
  graph: Pick<GraphAdmin, 'exchangeCode' | 'subscribeApp' | 'listPhoneNumbers' | 'listTemplates' | 'createTemplate' | 'sendText'>;
  accounts: WhatsappAccountsRepo;
  now?: () => number;
  limiter?: LoginLimiter;
  sendLimiter?: SendLimiter;
}

const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self' https://connect.facebook.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://*.facebook.com https://*.fbcdn.net",
  "connect-src 'self' https://*.facebook.com https://graph.facebook.com",
  'frame-src https://*.facebook.com',
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const digits = z.string().regex(/^\d{1,30}$/);
const connectSchema = z.object({
  code: z.string().min(10).max(4096),
  wabaId: digits,
  phoneNumberId: digits.nullable().optional(),
});

export const MAX_TEST_MESSAGE = 1000;
const sendSchema = z.object({
  to: z
    .string({ error: 'Enter the recipient number.' })
    .regex(/^[1-9]\d{7,14}$/, 'Number: digits only with the country code, 8 to 15 digits, no + or leading 0 (e.g. 923001234567).'),
  text: z
    .string({ error: 'Enter the message text.' })
    .trim()
    .min(1, 'Enter the message text.')
    .max(MAX_TEST_MESSAGE, `The message can have at most ${MAX_TEST_MESSAGE} characters.`),
});

/** Meta codes that need a plain explanation on the page. */
const SEND_ERRORS: Readonly<Record<number, string>> = {
  131030:
    "This number is not in the test number's allowed list. Add it in Meta App Dashboard → WhatsApp → API Setup, then try again.",
  131047: 'Free text can only be sent within 24 hours of the customer\'s last message. Use an approved template instead.',
  131026: 'The message could not be delivered to this number (is it on WhatsApp?).',
  190: 'The access token has expired or is invalid. Update META_ACCESS_TOKEN or connect again.',
};

function sendErrorMessage(err: AdminGraphError): string {
  const plain = err.metaCode === undefined ? undefined : SEND_ERRORS[err.metaCode];
  return plain ? `${plain} (code ${err.metaCode})` : err.message;
}

export function isAdminEnabled(password: string): boolean {
  return password.length >= MIN_ADMIN_PASSWORD;
}

function noStore(res: Response, csp: string): void {
  res.set({
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
  });
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** POSTs only from our own page: the browser always sends Origin on a POST. */
function sameOrigin(req: Request): boolean {
  const origin = req.get('origin');
  return Boolean(origin) && origin === `${req.protocol}://${req.get('host')}`;
}

function graphFailure(res: Response, err: unknown, what: string): void {
  if (err instanceof AdminGraphError) {
    logger.warn({ what, metaCode: err.metaCode, status: err.httpStatus, error: cleanError(err.message) }, 'admin graph call failed');
    res.status(err.httpStatus >= 500 ? 502 : 400).json({ error: err.message });
    return;
  }
  logger.error({ err, what }, 'admin request failed');
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
}

export function registerAdminRoutes(app: Express, deps: AdminDeps): void {
  const { config } = deps;
  if (!isAdminEnabled(config.password)) {
    logger.warn('admin page is off: ADMIN_PASSWORD must have at least 12 characters');
    return;
  }
  const now = deps.now ?? Date.now;
  const limiter = deps.limiter ?? new LoginLimiter();
  const sendLimiter = deps.sendLimiter ?? new SendLimiter();
  const sessionKey = deriveKey(config.appSecret, 'admin-session', config.password);
  const tokenKey = deriveKey(config.appSecret, 'token-encryption');
  const isSecure = (req: Request): boolean => config.secureCookie || req.secure;
  const cookieName = (req: Request): string => (isSecure(req) ? '__Host-wa_admin' : 'wa_admin');
  const featureType = config.coexistence ? COEXISTENCE_FEATURE : '';

  const loggedIn = (req: Request): boolean => isValidSession(sessionKey, readCookie(req, cookieName(req)), now());
  const cookie = (req: Request, value: string, maxAgeSeconds: number): string =>
    `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${isSecure(req) ? '; Secure' : ''}`;

  function requireLogin(req: Request, res: Response, next: NextFunction): void {
    res.set('Cache-Control', 'no-store');
    if (!loggedIn(req)) {
      res.status(401).json({ error: 'Please sign in again.' });
      return;
    }
    next();
  }

  function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
    if (sameOrigin(req)) return next();
    logger.warn({ path: req.path }, 'admin request rejected: wrong origin');
    res.status(403).json({ error: 'Request blocked: it did not come from this page.' });
  }

  /**
   * The WABA the page shows and edits, with the token to call Meta.
   * `writable: false` = a connected account exists but cannot be used; showing the test account
   * is fine, but creating a template there would go to the wrong account.
   */
  async function activeAccount(): Promise<{
    source: string;
    wabaId: string;
    token: string;
    phoneNumberId: string | null;
    note: string;
    writable: boolean;
  }> {
    const fallback = {
      source: 'Test account (server settings)',
      wabaId: config.envWabaId,
      token: config.envAccessToken,
      phoneNumberId: config.envPhoneNumberId,
    };
    let saved = null;
    try {
      saved = await deps.accounts.latest();
    } catch (err) {
      logger.warn({ err }, 'admin: could not read connected accounts');
      return { ...fallback, writable: false, note: 'Connected accounts could not be read; showing the test account.' };
    }
    if (!saved) return { ...fallback, writable: true, note: '' };
    try {
      const token = openToken(tokenKey, saved.accessTokenEnc, saved.wabaId);
      const note = saved.subscribed ? '' : 'This account is connected, but the app is not subscribed to its webhooks yet.';
      return {
        source: 'Connected with Embedded Signup',
        wabaId: saved.wabaId,
        token,
        phoneNumberId: saved.phoneNumberId,
        note,
        writable: true,
      };
    } catch {
      return {
        ...fallback,
        writable: false,
        note: 'The saved connection could not be read (was the app secret changed?). Connect again.',
      };
    }
  }

  app.get('/admin/whatsapp', (req, res) => {
    if (!loggedIn(req)) {
      noStore(res, LOGIN_CSP);
      res.type('html').send(loginPage());
      return;
    }
    noStore(res, PAGE_CSP);
    res
      .type('html')
      .send(adminPage({ appId: config.appId, esConfigId: config.esConfigId, graphVersion: config.graphVersion, featureType }));
  });

  app.get('/admin/whatsapp.js', (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.type('application/javascript').send(ADMIN_SCRIPT);
  });

  app.post('/admin/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    noStore(res, LOGIN_CSP);
    if (!sameOrigin(req)) {
      res.status(403).type('html').send(loginPage('Request blocked. Please open the page again.'));
      return;
    }
    const ip = req.ip ?? 'unknown';
    const wait = limiter.waitMinutes(ip, now());
    if (wait > 0) {
      logger.warn('admin login blocked: too many attempts');
      res.status(429).type('html').send(loginPage(`Too many attempts. Try again in ${wait} minute(s).`));
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!passwordMatches(password, config.password)) {
      limiter.recordFailure(ip, now());
      logger.warn('admin login failed');
      res.status(401).type('html').send(loginPage('Wrong password.'));
      return;
    }
    limiter.clear(ip);
    logger.info('admin login ok');
    res.set('Set-Cookie', cookie(req, createSession(sessionKey, now()), SESSION_TTL_MS / 1000));
    res.redirect(303, '/admin/whatsapp');
  });

  app.post('/admin/logout', (req, res) => {
    if (!sameOrigin(req)) {
      res.sendStatus(403);
      return;
    }
    res.set('Set-Cookie', cookie(req, '', 0));
    res.redirect(303, '/admin/whatsapp');
  });

  app.get('/admin/whatsapp/data', requireLogin, async (_req, res) => {
    const account = await activeAccount();
    const [phones, templates] = await Promise.allSettled([
      deps.graph.listPhoneNumbers(account.wabaId, account.token),
      deps.graph.listTemplates(account.wabaId, account.token),
    ]);
    const section = <T>(r: PromiseSettledResult<T[]>): { rows: T[] } | { error: string } => {
      if (r.status === 'fulfilled') return { rows: r.value };
      const message = r.reason instanceof AdminGraphError ? r.reason.message : 'Could not load this list.';
      logger.warn({ error: cleanError(message) }, 'admin list failed');
      return { error: message };
    };
    res.json({
      source: account.source,
      wabaId: account.wabaId,
      note: account.note,
      phoneNumbers: section(phones),
      templates: section(templates),
    });
  });

  app.post('/admin/whatsapp/connect', requireLogin, requireSameOrigin, express.json({ limit: '16kb' }), async (req, res) => {
    const parsed = connectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Embedded Signup did not return valid account details.' });
      return;
    }
    if (!config.appId) {
      res.status(400).json({ error: 'META_APP_ID is not set on the server.' });
      return;
    }
    const { code, wabaId, phoneNumberId } = parsed.data;
    let token: string;
    try {
      token = await deps.graph.exchangeCode(code);
    } catch (err) {
      graphFailure(res, err, 'exchange_code');
      return;
    }
    let subscribeError = '';
    try {
      await deps.graph.subscribeApp(wabaId, token);
    } catch (err) {
      subscribeError = err instanceof AdminGraphError ? err.message : 'unknown error';
    }
    try {
      await deps.accounts.save({
        wabaId,
        phoneNumberId: phoneNumberId ?? null,
        accessTokenEnc: sealToken(tokenKey, token, wabaId),
        featureType,
        subscribed: !subscribeError,
      });
    } catch (err) {
      logger.error({ err }, 'admin: could not save the connected account');
      res.status(500).json({ error: 'Connected at Meta, but saving the account failed. Please connect again.' });
      return;
    }
    logger.info({ wabaId, subscribed: !subscribeError, coexistence: config.coexistence }, 'admin: whatsapp account connected');
    if (subscribeError) {
      res.status(502).json({ error: `Connected, but subscribing the app to this account failed: ${subscribeError}` });
      return;
    }
    res.json({ ok: true, wabaId, phoneNumberId: phoneNumberId ?? null });
  });

  app.post('/admin/whatsapp/templates', requireLogin, requireSameOrigin, express.json({ limit: '16kb' }), async (req, res) => {
    const checked = checkTemplate(req.body);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const account = await activeAccount();
    if (!account.writable) {
      res.status(409).json({ error: `${account.note} No template was created.` });
      return;
    }
    try {
      const created = await deps.graph.createTemplate(account.wabaId, account.token, checked.payload);
      const { name, category, language } = checked.payload as { name: string; category: string; language: string };
      logger.info({ name, status: created.status }, 'admin: template created');
      res.json({ id: created.id, name, category, language, status: created.status });
    } catch (err) {
      graphFailure(res, err, 'create_template');
    }
  });

  app.post('/admin/whatsapp/send', requireLogin, requireSameOrigin, express.json({ limit: '8kb' }), async (req, res) => {
    const parsed = sendSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Check the number and the message.' });
      return;
    }
    const { to, text } = parsed.data;
    const account = await activeAccount();
    if (!account.writable) {
      res.status(409).json({ error: `${account.note} No message was sent.` });
      return;
    }
    if (!account.phoneNumberId) {
      res.status(409).json({ error: 'The connected account has no phone number ID. Connect again and pick a phone number.' });
      return;
    }
    const wait = sendLimiter.take(req.ip ?? 'unknown', now());
    if (wait > 0) {
      res.status(429).json({ error: `Too many test messages. Try again in ${wait} minute${wait === 1 ? '' : 's'}.` });
      return;
    }
    try {
      const { messageId } = await deps.graph.sendText(account.phoneNumberId, account.token, to, text);
      logger.info({ to: maskPhone(to), messageId }, 'admin: test message sent');
      res.json({ ok: true, messageId });
    } catch (err) {
      if (!(err instanceof AdminGraphError)) {
        graphFailure(res, err, 'send_message');
        return;
      }
      logger.warn({ to: maskPhone(to), metaCode: err.metaCode, status: err.httpStatus }, 'admin: test message failed');
      res.status(err.httpStatus >= 500 ? 502 : 400).json({ error: sendErrorMessage(err) });
    }
  });
}
