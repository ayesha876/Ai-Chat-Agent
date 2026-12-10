/**
 * HTTP layer: Meta webhook verification (GET) and delivery (POST).
 * POST flow: verify signature on raw bytes -> log raw payload -> parse -> handle -> 200.
 *
 * Status codes matter because Meta retries anything that is not 200:
 *  - temporary failures (DB down, timeouts) -> 500 so Meta retries; dedupe makes that safe
 *  - permanent failures (bad data) -> 200 + error saved on the webhook_events row for replay,
 *    otherwise Meta would retry the same broken payload for 7 days
 */
import express, { type Request, type Response } from 'express';
import type { Adapters } from './adapters/index.js';
import { env } from './config/env.js';
import { handleEvent } from './core/inbound.js';
import { logEvent } from './db/repos/eventLog.js';
import * as webhookEvents from './db/repos/webhookEvents.js';
import { registerLegalPages } from './legal/pages.js';
import { logger } from './logger.js';
import { parseWebhook, webhookFields } from './webhook/parse.js';
import { describeWebhook } from './webhook/requestLog.js';
import { stripNulChars } from './webhook/sanitize.js';
import { verifySignature } from './webhook/signature.js';

// Meta may batch up to 1,000 updates in one POST.
const MAX_BODY = '5mb';

const TRANSIENT_NODE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);

/** True for errors worth a Meta retry (connection/availability), false for bad data. */
export function isTransientError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (typeof code === 'string') {
    if (TRANSIENT_NODE_CODES.has(code)) return true;
    // Postgres SQLSTATE: 08 connection, 53 resources, 57P operator intervention, 40001/40P01 serialization/deadlock.
    if (/^(08|53|57P)/.test(code) || code === '40001' || code === '40P01') return true;
  }
  const message = err instanceof Error ? err.message.toLowerCase() : '';
  return message.includes('timeout') || message.includes('connection terminated');
}

function verifyWebhook(req: Request, res: Response): void {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === env.META_VERIFY_TOKEN && typeof challenge === 'string') {
    res.status(200).type('text/plain').send(challenge);
    return;
  }
  logger.warn('webhook verification failed');
  res.sendStatus(403);
}

async function receiveWebhook(adapters: Adapters, req: Request, res: Response): Promise<void> {
  const raw = req.body;
  // One line per request, before any check, to show whether Meta is calling at all.
  logger.info(
    { bytes: Buffer.isBuffer(raw) ? raw.length : 0, signed: Boolean(req.get('x-hub-signature-256')) },
    'webhook POST received',
  );
  if (!Buffer.isBuffer(raw)) {
    res.sendStatus(400);
    return;
  }

  if (!verifySignature(raw, req.get('x-hub-signature-256'), env.META_APP_SECRET)) {
    // Logged only (not stored) so unauthenticated traffic cannot fill the DB.
    logger.warn({ ip: req.ip, bytes: raw.length }, 'webhook rejected: invalid signature');
    res.sendStatus(401);
    return;
  }

  let payload: unknown;
  try {
    payload = stripNulChars(JSON.parse(raw.toString('utf8')));
  } catch {
    res.sendStatus(400);
    return;
  }
  logger.info(describeWebhook(payload), 'webhook signature ok');

  // If this insert fails the DB is unavailable: let it throw -> 500 -> Meta retries.
  const eventId = await webhookEvents.recordValid(webhookFields(payload), payload);
  try {
    const { events, problems } = parseWebhook(payload, { phoneNumberId: env.META_PHONE_NUMBER_ID });
    if (problems.length) await logEvent('parse_problem', null, { problems, webhookEventId: eventId });
    for (const event of events) {
      await handleEvent(adapters, event);
    }
    await webhookEvents.markProcessed(eventId);
    res.sendStatus(200);
  } catch (err) {
    const transient = isTransientError(err);
    logger.error({ err, webhookEventId: eventId, transient }, 'webhook processing failed');
    await webhookEvents.markProcessed(eventId, (err as Error).message).catch(() => undefined);
    res.sendStatus(transient ? 500 : 200);
  }
}

export function createApp(adapters: Adapters): express.Express {
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  registerLegalPages(app, env.PRIVACY_BUSINESS_NAME);
  app.get('/webhook', verifyWebhook);
  // Raw body is required: the signature is computed over the exact bytes Meta sent.
  app.post('/webhook', express.raw({ type: '*/*', limit: MAX_BODY }), (req, res, next) => {
    receiveWebhook(adapters, req, res).catch(next);
  });

  return app;
}
