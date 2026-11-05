/**
 * WhatsApp Cloud API client (POST /{version}/{phone_number_id}/messages).
 * The base URL is the only difference between modes:
 *   simulator -> http://localhost:4001 (fake Graph API in the simulator)
 *   meta_*    -> https://graph.facebook.com
 *
 * Retry policy (exponential backoff + jitter):
 *  - Sending a message is NOT idempotent: after a timeout or 5xx, Meta may have
 *    already delivered it, and a retry would send the customer a duplicate.
 *    So sends retry only when Meta definitely rejected the request
 *    (rate limits) or the connection never opened.
 *  - Read receipt + typing indicator is idempotent, so it retries any transient error.
 */
import type { MessagingProvider, SendResult } from './types.js';

export interface GraphClientOptions {
  baseUrl: string;
  version: string;
  phoneNumberId: string;
  accessToken: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Rate-limit codes: the request was rejected, nothing was sent. */
const RATE_LIMIT_CODES = new Set([4, 80007, 130429]);
/** Temporary server-side errors: unknown whether anything was sent. */
const TEMPORARY_CODES = new Set([1, 2, 131000, 133004]);
/** Network errors where the connection never opened, so nothing was sent. */
const NOT_SENT_NET_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export class GraphApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly metaCode?: number,
    /** Meta rejected the request before processing it (safe to retry any call). */
    readonly rejectedBeforeSend = false,
    /** Temporary failure (only safe to retry idempotent calls). */
    readonly temporary = false,
  ) {
    super(message);
    this.name = 'GraphApiError';
  }
}

interface GraphErrorBody {
  error?: { message?: string; code?: number };
}

function networkCode(err: unknown): string | undefined {
  const cause = (err as { cause?: { code?: unknown } })?.cause;
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

/** Decides whether a failed call may be retried without risking a duplicate message. */
export function isSafeToRetry(err: unknown, idempotent: boolean): boolean {
  if (err instanceof GraphApiError) {
    return err.rejectedBeforeSend || (idempotent && err.temporary);
  }
  // Fetch/network failures (including our own timeout).
  if (idempotent) return true;
  const code = networkCode(err);
  return code !== undefined && NOT_SENT_NET_CODES.has(code);
}

export class GraphMessagingProvider implements MessagingProvider {
  private readonly opts: Required<Omit<GraphClientOptions, 'fetchImpl' | 'sleep'>> &
    Pick<GraphClientOptions, 'fetchImpl' | 'sleep'>;

  constructor(options: GraphClientOptions) {
    this.opts = { maxAttempts: 3, baseDelayMs: 500, timeoutMs: 10_000, ...options };
  }

  async sendText(to: string, body: string, replyToWamid?: string): Promise<SendResult> {
    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body },
      ...(replyToWamid ? { context: { message_id: replyToWamid } } : {}),
    });
  }

  async sendTemplate(to: string, name: string, languageCode: string, bodyParams: string[]): Promise<SendResult> {
    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name,
        language: { code: languageCode },
        components: bodyParams.length
          ? [{ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text })) }]
          : [],
      },
    });
  }

  async markReadWithTyping(wamid: string): Promise<void> {
    await this.post(
      { messaging_product: 'whatsapp', status: 'read', message_id: wamid, typing_indicator: { type: 'text' } },
      true,
    );
  }

  async markRead(wamid: string): Promise<void> {
    await this.post({ messaging_product: 'whatsapp', status: 'read', message_id: wamid }, true);
  }

  private async sendMessage(payload: object): Promise<SendResult> {
    const res = (await this.post(payload, false)) as { messages?: { id?: string }[] };
    const wamid = res.messages?.[0]?.id;
    if (!wamid) throw new GraphApiError('Graph API response had no message id', 200);
    return { wamid };
  }

  private async post(payload: object, idempotent: boolean): Promise<unknown> {
    const { baseUrl, version, phoneNumberId, maxAttempts, baseDelayMs } = this.opts;
    const url = `${baseUrl.replace(/\/$/, '')}/${version}/${phoneNumberId}/messages`;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.postOnce(url, payload);
      } catch (err) {
        lastError = err;
        if (attempt === maxAttempts || !isSafeToRetry(err, idempotent)) break;
        const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * baseDelayMs);
        await sleep(delay);
      }
    }
    throw lastError;
  }

  private async postOnce(url: string, payload: object): Promise<unknown> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.opts.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = {};
    }
    if (res.ok) return body;

    const err = (body as GraphErrorBody).error;
    const code = err?.code;
    const rejected = res.status === 429 || (code !== undefined && RATE_LIMIT_CODES.has(code));
    const temporary = res.status >= 500 || (code !== undefined && TEMPORARY_CODES.has(code));
    throw new GraphApiError(err?.message ?? `Graph API HTTP ${res.status}`, res.status, code, rejected, temporary);
  }
}
