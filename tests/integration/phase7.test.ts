/**
 * Phase 7 against the real DB ("test" schema), no Gemini: the 24h window guard (before the
 * AI call, right before sending, and Meta's 131047 on the send call or in a failed status),
 * message costs from status webhooks, Meta's free ad window expiry, free tier alerts and the
 * owner's `cost` command.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { AlertProvider } from '../../src/adapters/alerts/types.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { pool } from '../../src/db/pool.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
/** Fake LLM: counts calls; `during` runs while the reply is being "generated". */
const llm = {
  calls: 0,
  during: null as null | (() => Promise<void>),
  async complete(_input: CompletionInput): Promise<Completion> {
    llm.calls++;
    if (llm.during) await llm.during();
    return { text: '{"reply":"Ji, P-09 2100 se shuru hai.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

const alertTexts: string[] = [];
const alertCtl = { failNext: 0 };
const HOUR_MS = 3_600_000;

let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextCustomer = () => `9230070000${String(++n).padStart(2, '0')}`;

const texts = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to);
const events = (kind: string, waId: string) =>
  q<{ data: Record<string, unknown> }>(
    'SELECT e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id WHERE e.kind = $1 AND c.wa_id = $2 ORDER BY e.id',
    [kind, waId],
  );
const convo = async (waId: string) =>
  (await q<{ mode: string; free_window_expires_at: Date | null }>('SELECT * FROM conversations WHERE wa_id = $1', [waId]))[0];

async function says(waId: string, body: string, secondsAgo = 0): Promise<void> {
  const timestamp = String(Math.floor((Date.now() - secondsAgo * 1000) / 1000));
  await postSigned(app, P.customerText(ids, { from: waId, name: 'Hina', body, timestamp }));
  await settle(adapters);
}

const servicePricing = (billable = false): P.PricingInput =>
  billable
    ? { billable: true, pricing_model: 'PMP', category: 'service', type: 'regular' }
    : { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service' };

async function status(
  wamid: string,
  recipient: string,
  s: { status?: 'sent' | 'delivered' | 'read' | 'failed'; pricing?: P.PricingInput; conversation?: P.ConversationInput; errorCode?: number } = {},
): Promise<void> {
  await postSigned(app, P.statusUpdate(ids, { wamid, recipient, status: s.status ?? 'sent', ...s }));
  await drainBackground();
}

/** Sends an admin command and returns the one reply the owner got. */
async function admin(body: string): Promise<string> {
  const before = texts(env.OWNER_ADMIN_NUMBER).length;
  await postSigned(app, P.customerText(ids, { from: env.OWNER_ADMIN_NUMBER, name: 'Owner', body }));
  await drainBackground();
  const replies = texts(env.OWNER_ADMIN_NUMBER).slice(before);
  expect(replies).toHaveLength(1);
  return replies[0]?.body ?? '';
}

beforeAll(async () => {
  ({ graph } = await setup());
  const base = createAdapters();
  const alerts: AlertProvider = {
    sendHandoffAlert: (a) => base.alerts.sendHandoffAlert(a),
    sendText: async (t) => {
      if (alertCtl.failNext > 0) {
        alertCtl.failNext--;
        throw new Error('alert channel down');
      }
      alertTexts.push(t);
    },
  };
  adapters = { ...base, llm, alerts };
  app = createApp(adapters);
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(() => {
  graph.reset();
  llm.calls = 0;
  llm.during = null;
  alertTexts.length = 0;
  alertCtl.failNext = 0;
});
afterEach(async () => {
  await drainBackground();
});

describe('24h window guard', () => {
  it('open window: normal reply (control)', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?');
    expect(texts(waId)).toHaveLength(1);
    expect(await events('reply_window_closed', waId)).toEqual([]);
  });

  it('closed before the AI call: no LLM call, nothing sent, owner alerted, chat stays AI', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?', 25 * 3600); // Meta delivered it 25h late (window long closed)

    expect(llm.calls).toBe(0);
    expect(texts(waId)).toHaveLength(0);
    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['before_llm']);
    expect(alertTexts).toHaveLength(1);
    expect(alertTexts[0]).toContain(`Hina (${waId}): 24h window band`);
    expect(alertTexts[0]).toContain('Customer: "P-09 price?"');
    expect((await convo(waId))?.mode).toBe('ai');

    // The customer writes again: the window reopens and the AI answers normally.
    await says(waId, 'hello?');
    expect(texts(waId)).toHaveLength(1);
  });

  it('inside the safety margin counts as closed', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?', 24 * 3600 - 120); // 2 minutes left, margin is 5
    expect(texts(waId)).toHaveLength(0);
    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['before_llm']);
  });

  it('closes while the reply is being generated: re-checked right before sending', async () => {
    const waId = nextCustomer();
    llm.during = async () => {
      await q("UPDATE conversations SET service_window_expires_at = now() - interval '1 minute' WHERE wa_id = $1", [waId]);
    };
    await says(waId, 'P-09 price?');
    expect(llm.calls).toBe(1);
    expect(texts(waId)).toHaveLength(0);
    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['before_send']);
    expect(alertTexts).toHaveLength(1);
  });

  it("Meta rejects the send with 131047: same handling, no handoff", async () => {
    const waId = nextCustomer();
    graph.failNext(1, 400, 'send', 131047);
    await says(waId, 'P-09 price?');
    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['send']);
    expect(await events('reply_failed', waId)).toEqual([]);
    expect((await convo(waId))?.mode).toBe('ai');
    expect(alertTexts).toHaveLength(1);
  });

  it('other send errors still hand off (Phase 2 behaviour unchanged)', async () => {
    const waId = nextCustomer();
    graph.failNext(1, 400, 'send', 131026);
    await says(waId, 'P-09 price?');
    expect(await events('reply_window_closed', waId)).toEqual([]);
    expect((await convo(waId))?.mode).toBe('human');
  });
});

describe('failed status for an AI message', () => {
  it('131047 later in a failed status -> owner alerted once (repeat status ignored)', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?');
    const wamid = texts(waId)[0]?.wamid as string;
    alertTexts.length = 0;

    await status(wamid, waId, { status: 'failed', errorCode: 131047 });
    await status(wamid, waId, { status: 'failed', errorCode: 131047 });

    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['status']);
    expect(alertTexts).toHaveLength(1);
    expect(alertTexts[0]).toContain('24h window band');
  });

  it('131047 for a message not stored yet (status beat our insert) -> still alerted', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?');
    alertTexts.length = 0;
    await status('wamid.not-stored-yet', waId, { status: 'failed', errorCode: 131047 });
    expect((await events('reply_window_closed', waId)).map((e) => e.data.stage)).toEqual(['status_unmatched']);
    expect(alertTexts).toHaveLength(1);
  });

  it('other failure codes -> delivery failed alert with the code', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?');
    const wamid = texts(waId)[0]?.wamid as string;
    alertTexts.length = 0;

    await status(wamid, waId, { status: 'failed', errorCode: 131049 });
    expect(await events('reply_delivery_failed', waId)).toHaveLength(1);
    expect(alertTexts).toEqual([`Hina (${waId}): AI ka message deliver nahi hua (Meta error 131049). Chat check karein aur app se reply karein.`]);
  });
});

describe('message costs', () => {
  it('a priced status is stored once per message, keeping the first status time', async () => {
    const waId = nextCustomer();
    await says(waId, 'P-09 price?');
    const wamid = texts(waId)[0]?.wamid as string;
    await status(wamid, waId, { status: 'sent', pricing: servicePricing() });
    await status(wamid, waId, { status: 'delivered', pricing: servicePricing() });

    const rows = await q<Record<string, unknown>>(
      'SELECT mc.billable, mc.category, mc.type, c.wa_id FROM message_costs mc JOIN conversations c ON c.id = mc.conversation_id WHERE mc.wamid = $1',
      [wamid],
    );
    expect(rows).toEqual([{ billable: false, category: 'service', type: 'free_customer_service', wa_id: waId }]);
  });

  it('statuses out of order: the earliest status time is kept', async () => {
    const waId = nextCustomer();
    await says(waId, 'hi');
    /** The status payload with Meta's timestamp replaced (unix seconds). */
    const statusAt = (unixSeconds: number) =>
      JSON.stringify(P.statusUpdate(ids, { wamid: 'wamid.order-1', recipient: waId, status: 'delivered', pricing: servicePricing() }))
        .replace(/"timestamp":"\d+"/, `"timestamp":"${unixSeconds}"`);
    const t0 = Math.floor(Date.now() / 1000);
    await postSigned(app, statusAt(t0)); // "read"-time status arrives first
    await postSigned(app, statusAt(t0 - 60)); // the earlier one arrives late
    await drainBackground();
    const rows = await q<{ priced_at: Date }>('SELECT priced_at FROM message_costs WHERE wamid = $1', ['wamid.order-1']);
    expect(rows[0]?.priced_at.getTime()).toBe((t0 - 60) * 1000);
  });

  it('pricing for a message we never stored (e.g. sent from the Business app) is still counted', async () => {
    const waId = nextCustomer();
    await says(waId, 'hi');
    await status('wamid.app-only-1', waId, { pricing: servicePricing(true) });
    const rows = await q<{ conversation_id: string | null; billable: boolean }>(
      'SELECT conversation_id, billable FROM message_costs WHERE wamid = $1',
      ['wamid.app-only-1'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.billable).toBe(true);
    expect(rows[0]?.conversation_id).not.toBeNull();
  });

  it("Meta's free entry point expiry replaces our estimate", async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'Hina', body: 'Ad se aayi hoon', referral: P.fbAdReferral() }));
    await settle(adapters);
    const estimate = (await convo(waId))?.free_window_expires_at;
    expect(estimate).toBeInstanceOf(Date);

    const metaExpiry = new Date(Math.floor((Date.now() + 6 * 24 * HOUR_MS) / 1000) * 1000);
    const wamid = texts(waId)[0]?.wamid as string;
    await status(wamid, waId, {
      pricing: { billable: false, pricing_model: 'PMP', category: 'referral_conversion', type: 'free_entry_point' },
      conversation: { id: 'conv-x', expiresAt: metaExpiry, originType: 'referral_conversion' },
    });
    expect((await convo(waId))?.free_window_expires_at?.toISOString()).toBe(metaExpiry.toISOString());
    expect(await events('free_window_updated', waId)).toHaveLength(1);
  });
});

describe('free tier alerts and the cost command', () => {
  /** n already-priced service messages this month (bulk insert, no webhooks). */
  const preload = (count: number, prefix: string) =>
    q(
      `INSERT INTO message_costs (wamid, recipient, billable, pricing_model, category, type, priced_at)
       SELECT $2 || g, '923000000001', false, 'PMP', 'service', 'free_customer_service', now()
         FROM generate_series(1, $1::int) g`,
      [count, prefix],
    );

  it('alerts once at 800 and once at 1000; a failed alert is retried on the next status', async () => {
    await q('DELETE FROM message_costs');
    await q('DELETE FROM cost_alerts');
    const waId = nextCustomer();
    await says(waId, 'hi');

    await preload(798, 'wamid.pre-a-');
    await status('wamid.t-1', waId, { pricing: servicePricing() }); // 799
    expect(alertTexts).toEqual([]);

    alertCtl.failNext = 1;
    await status('wamid.t-2', waId, { pricing: servicePricing() }); // 800, alert fails
    expect(alertTexts).toEqual([]);
    await status('wamid.t-3', waId, { pricing: servicePricing() }); // 801, retried
    expect(alertTexts).toHaveLength(1);
    expect(alertTexts[0]).toContain('801/1000 service messages');
    await status('wamid.t-4', waId, { pricing: servicePricing() }); // 802, no repeat
    expect(alertTexts).toHaveLength(1);

    await preload(197, 'wamid.pre-b-');
    await status('wamid.t-5', waId, { pricing: servicePricing(true) }); // 1000
    expect(alertTexts).toHaveLength(2);
    expect(alertTexts[1]).toContain('free tier khatam');
    expect(await q('SELECT threshold FROM cost_alerts ORDER BY threshold')).toEqual([{ threshold: 800 }, { threshold: 1000 }]);
  });

  it('cost: today and this month, rate not set for billable messages', async () => {
    await q('DELETE FROM message_costs');
    const waId = nextCustomer();
    await says(waId, 'hi');
    await status('wamid.c-1', waId, { pricing: servicePricing() });
    await status('wamid.c-2', waId, { pricing: servicePricing() });
    await status('wamid.c-3', waId, { pricing: servicePricing(true) });

    expect((await admin('cost')).split('\n')).toEqual([
      'Cost (aaj | is mahine):',
      'Messages: 3 | 3',
      'Free: 2 | 2',
      'Billable: 1 | 1 (service 1)',
      'Free tier: 3/1000 service messages is mahine',
      'Estimated: rate not set (service)',
    ]);
  });

  it('status shows a closed window', async () => {
    const waId = nextCustomer();
    await says(waId, 'hi', 25 * 3600);
    const lines = (await admin(`status ${waId}`)).split('\n');
    expect(lines[2]).toBe('24h window: band (AI reply nahi kar sakta)');
  });
});
