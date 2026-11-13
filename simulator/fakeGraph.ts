/**
 * Fake WhatsApp Cloud API (Graph) server. With MESSAGING_PROVIDER=simulator our
 * real Graph client sends here instead of graph.facebook.com, so the full send
 * path is exercised. It records/prints outgoing messages and can answer with
 * Meta-style responses and errors.
 */
import type { Server } from 'node:http';
import express from 'express';
import { newWamid } from './payloads.js';

export interface OutboundRecord {
  kind: 'text' | 'template' | 'read_typing' | 'read' | 'other';
  to?: string;
  body?: string;
  wamid?: string;
  payload: Record<string, unknown>;
  at: Date;
}

export interface FakeGraphOptions {
  port: number;
  accessToken: string;
  /** Called after each accepted outgoing message (used by the CLI to print and send statuses). */
  onOutbound?: (record: OutboundRecord) => void;
}

/** 'read_typing' = any read-receipt call (with or without typing). */
export type CallKind = 'send' | 'read_typing' | 'any';

export interface FakeGraph {
  outbound: OutboundRecord[];
  /**
   * Makes the next N calls fail with this HTTP status (to test retries).
   * `only` limits it to message sends or to read/typing calls; default: any call.
   * `metaCode` is the Meta error code in the response (default 131000, temporary error;
   * 131047 = 24h window closed).
   */
  failNext(times: number, httpStatus: number, only?: CallKind, metaCode?: number): void;
  reset(): void;
  close(): Promise<void>;
}

export async function startFakeGraph(opts: FakeGraphOptions): Promise<FakeGraph> {
  const outbound: OutboundRecord[] = [];
  const NO_FAILURES = { remaining: 0, status: 500, only: 'any' as CallKind, code: 131000 };
  let failures: { remaining: number; status: number; only: CallKind; code: number } = NO_FAILURES;

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.post('/:version/:phoneNumberId/messages', (req, res) => {
    if (req.get('authorization') !== `Bearer ${opts.accessToken}`) {
      res.status(401).json({ error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } });
      return;
    }
    const body = req.body as Record<string, unknown>;
    const kind: CallKind = body.status === 'read' ? 'read_typing' : 'send';
    if (failures.remaining > 0 && (failures.only === 'any' || failures.only === kind)) {
      failures = { ...failures, remaining: failures.remaining - 1 };
      res.status(failures.status).json({ error: { message: 'Simulated failure', code: failures.code } });
      return;
    }

    if (body.status === 'read') {
      const record: OutboundRecord = { kind: body.typing_indicator ? 'read_typing' : 'read', payload: body, at: new Date() };
      outbound.push(record);
      opts.onOutbound?.(record);
      res.json({ success: true });
      return;
    }

    const to = String(body.to ?? '');
    const wamid = newWamid();
    const type = body.type === 'text' || body.type === 'template' ? body.type : 'other';
    const text = (body.text as { body?: string } | undefined)?.body;
    const record: OutboundRecord = { kind: type, to, body: text, wamid, payload: body, at: new Date() };
    outbound.push(record);
    opts.onOutbound?.(record);
    res.json({ messaging_product: 'whatsapp', contacts: [{ input: to, wa_id: to }], messages: [{ id: wamid }] });
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(opts.port, () => resolve(s));
  });

  return {
    outbound,
    failNext(times, httpStatus, only = 'any', metaCode = 131000) {
      failures = { remaining: times, status: httpStatus, only, code: metaCode };
    },
    reset() {
      outbound.length = 0;
      failures = NO_FAILURES;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
