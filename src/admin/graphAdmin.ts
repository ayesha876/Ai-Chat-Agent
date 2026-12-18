/**
 * Graph API calls of the admin page: Embedded Signup code exchange, app subscription,
 * phone numbers and message templates of a WhatsApp Business Account, and a test text message.
 * Tokens travel only in the Authorization header (or, for the code exchange, in the
 * request to Meta) and never appear in an error message.
 */
import { z } from 'zod';

const TIMEOUT_MS = 15_000;

export class AdminGraphError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly metaCode?: number,
  ) {
    super(message);
    this.name = 'AdminGraphError';
  }
}

export interface GraphAdminOptions {
  baseUrl: string;
  version: string;
  appId: string;
  appSecret: string;
  fetchImpl?: typeof fetch;
}

export interface PhoneNumberRow {
  id: string;
  number: string;
  displayName: string;
  qualityRating: string;
  status: string;
}

export interface TemplateRow {
  id: string;
  name: string;
  category: string;
  language: string;
  status: string;
}

const graphErrorSchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      code: z.number().optional(),
      error_user_title: z.string().optional(),
      error_user_msg: z.string().optional(),
    })
    .optional(),
});

/** A short message for the page: Meta's user message when there is one. */
export function describeGraphError(body: unknown, httpStatus: number, secrets: readonly string[]): AdminGraphError {
  const parsed = graphErrorSchema.safeParse(body);
  const error = parsed.success ? parsed.data.error : undefined;
  const parts = [error?.error_user_title, error?.error_user_msg ?? error?.message].filter(Boolean);
  let message = parts.length ? parts.join(': ') : `Meta returned HTTP ${httpStatus}`;
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join('[hidden]');
  }
  const code = error?.code;
  return new AdminGraphError(code === undefined ? message : `${message} (code ${code})`, httpStatus, code);
}

export class GraphAdmin {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: GraphAdminOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private url(path: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams(query).toString();
    return `${this.opts.baseUrl}/${this.opts.version}/${path}${params ? `?${params}` : ''}`;
  }

  private async call(url: string, init: RequestInit, secrets: readonly string[]): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new AdminGraphError('Could not reach Meta. Please try again.', 502);
    }
    const body: unknown = await res.json().catch(() => ({}));
    if (!res.ok) throw describeGraphError(body, res.status, [...secrets, this.opts.appSecret]);
    return body;
  }

  private withToken(method: 'GET' | 'POST', token: string, url: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return this.call(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, [token]);
  }

  /** Embedded Signup gives a short-lived code; Meta swaps it for a business token. */
  async exchangeCode(code: string): Promise<string> {
    const url = this.url('oauth/access_token', {
      client_id: this.opts.appId,
      client_secret: this.opts.appSecret,
      code,
    });
    const body = await this.call(url, { method: 'GET' }, [code]);
    const parsed = z.object({ access_token: z.string().min(10) }).safeParse(body);
    if (!parsed.success) throw new AdminGraphError('Meta did not return an access token.', 502);
    return parsed.data.access_token;
  }

  /** Webhooks for this WABA then reach our app. */
  async subscribeApp(wabaId: string, token: string): Promise<void> {
    await this.withToken('POST', token, this.url(`${wabaId}/subscribed_apps`));
  }

  async listPhoneNumbers(wabaId: string, token: string): Promise<PhoneNumberRow[]> {
    const url = this.url(`${wabaId}/phone_numbers`, {
      fields: 'display_phone_number,verified_name,quality_rating,status',
      limit: '50',
    });
    const body = await this.withToken('GET', token, url);
    const row = z.object({
      id: z.string(),
      display_phone_number: z.string().optional(),
      verified_name: z.string().optional(),
      quality_rating: z.string().optional(),
      status: z.string().optional(),
    });
    const parsed = z.object({ data: z.array(row).default([]) }).safeParse(body);
    if (!parsed.success) throw new AdminGraphError('Unexpected answer from Meta for phone numbers.', 502);
    return parsed.data.data.map((p) => ({
      id: p.id,
      number: p.display_phone_number ?? '',
      displayName: p.verified_name ?? '',
      qualityRating: p.quality_rating ?? 'UNKNOWN',
      status: p.status ?? 'UNKNOWN',
    }));
  }

  async listTemplates(wabaId: string, token: string): Promise<TemplateRow[]> {
    const url = this.url(`${wabaId}/message_templates`, { fields: 'name,category,language,status', limit: '100' });
    const body = await this.withToken('GET', token, url);
    const row = z.object({
      id: z.string(),
      name: z.string(),
      category: z.string().optional(),
      language: z.string().optional(),
      status: z.string().optional(),
    });
    const parsed = z.object({ data: z.array(row).default([]) }).safeParse(body);
    if (!parsed.success) throw new AdminGraphError('Unexpected answer from Meta for templates.', 502);
    return parsed.data.data.map((t) => ({
      id: t.id,
      name: t.name,
      category: t.category ?? '',
      language: t.language ?? '',
      status: t.status ?? 'UNKNOWN',
    }));
  }

  async createTemplate(wabaId: string, token: string, payload: unknown): Promise<{ id: string; status: string }> {
    const body = await this.withToken('POST', token, this.url(`${wabaId}/message_templates`), payload);
    const parsed = z.object({ id: z.string(), status: z.string().default('PENDING') }).safeParse(body);
    if (!parsed.success) throw new AdminGraphError('Unexpected answer from Meta after creating the template.', 502);
    return parsed.data;
  }

  /** A plain text message (no link preview). Meta accepting it does not mean it was delivered. */
  async sendText(phoneNumberId: string, token: string, to: string, text: string): Promise<{ messageId: string }> {
    const body = await this.withToken('POST', token, this.url(`${phoneNumberId}/messages`), {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: text },
    });
    const parsed = z.object({ messages: z.array(z.object({ id: z.string().min(1) })) }).safeParse(body);
    const messageId = parsed.success ? parsed.data.messages[0]?.id : undefined;
    if (!messageId) throw new AdminGraphError('Meta did not return a message ID.', 502);
    return { messageId };
  }
}
