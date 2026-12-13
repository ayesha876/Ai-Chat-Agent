import request from 'supertest';
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import { FIXED_TEST_REPLY } from '../../src/adapters/llm/mock.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { replyToCustomer } from '../../src/core/reply.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool } from '../../src/db/pool.js';
import * as conversations from '../../src/db/repos/conversations.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
/** Fresh customer number per test so tests don't interfere. */
const nextCustomer = () => `9230010000${String(++n).padStart(2, '0')}`;

async function convo(waId: string) {
  const rows = await q('SELECT * FROM conversations WHERE wa_id = $1', [waId]);
  return rows[0];
}

async function msgs(waId: string) {
  return q(
    `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.wa_id = $1 ORDER BY m.id`,
    [waId],
  );
}

const sentTo = (waId: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === waId);

beforeAll(async () => {
  ({ app, graph, adapters } = await setup());
});

afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});

beforeEach(() => {
  graph.reset();
});

afterEach(async () => {
  await drainBackground();
});

describe('GET /webhook verification', () => {
  it('returns the challenge when the verify token matches', async () => {
    const res = await request(app)
      .get('/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': env.META_VERIFY_TOKEN, 'hub.challenge': '1158201444' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('1158201444');
  });

  it('returns 403 for a wrong verify token', async () => {
    const res = await request(app)
      .get('/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': 'x' });
    expect(res.status).toBe(403);
  });
});

describe('POST /webhook security', () => {
  it('rejects a bad signature with 401, stores nothing (not even the raw log) and sends nothing', async () => {
    const waId = nextCustomer();
    const [before] = await q<{ n: string }>('SELECT count(*) AS n FROM webhook_events');
    const res = await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }), 'sha256=deadbeef');
    await settle(adapters);
    expect(res.status).toBe(401);
    expect(await convo(waId)).toBeUndefined();
    expect(sentTo(waId)).toHaveLength(0);
    const [after] = await q<{ n: string }>('SELECT count(*) AS n FROM webhook_events');
    expect(after?.n).toBe(before?.n);
  });

  it('rejects a missing signature header', async () => {
    const res = await request(app).post('/webhook').set('Content-Type', 'application/json').send('{}');
    expect(res.status).toBe(401);
  });

  it('returns 400 for a correctly signed but invalid JSON body', async () => {
    const res = await postSigned(app, '{not json');
    expect(res.status).toBe(400);
  });
});

describe('customer text message', () => {
  it('stores conversation + message and sends the fixed test reply', async () => {
    const waId = nextCustomer();
    const res = await postSigned(app, P.customerText(ids, { from: waId, name: 'Ayesha', body: 'Price kya hai?' }));
    await settle(adapters);
    expect(res.status).toBe(200);

    const c = await convo(waId);
    expect(c).toMatchObject({ customer_name: 'Ayesha', mode: 'ai', entry_source: 'organic' });
    expect(c?.service_window_expires_at).toBeTruthy();

    const replies = sentTo(waId);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toBe(FIXED_TEST_REPLY);

    const m = await msgs(waId);
    expect(m.map((r) => [r.sender, r.direction, r.body])).toEqual([
      ['customer', 'in', 'Price kya hai?'],
      ['ai', 'out', FIXED_TEST_REPLY],
    ]);
    expect(m[1]?.wamid).toBe(replies[0]?.wamid);
  });

  it('keeps Urdu script and emoji intact', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'علی', body: 'قیمت کیا ہے؟ 👍' }));
    await settle(adapters);
    const [first] = await msgs(waId);
    expect(first?.body).toBe('قیمت کیا ہے؟ 👍');
    expect((await convo(waId))?.customer_name).toBe('علی');
  });

  it('logs the raw webhook as processed', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    const [ev] = await q("SELECT * FROM webhook_events WHERE raw::text LIKE $1", [`%${waId}%`]);
    expect(ev).toMatchObject({ signature_valid: true, fields: ['messages'], error: null });
    expect(ev?.processed_at).toBeTruthy();
  });
});

describe('dedupe', () => {
  it('a duplicate webhook (same wamid) is stored once and replied to once', async () => {
    const waId = nextCustomer();
    const payload = P.customerText(ids, { from: waId, name: 'X', body: 'hello' });
    const first = await postSigned(app, payload);
    const second = await postSigned(app, payload);
    await settle(adapters);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await msgs(waId)).filter((m) => m.sender === 'customer')).toHaveLength(1);
    expect(sentTo(waId)).toHaveLength(1);
    const [dup] = await q("SELECT * FROM event_log WHERE kind = 'duplicate_ignored' ORDER BY id DESC LIMIT 1");
    expect(dup).toBeTruthy();
  });
});

describe('ad referrals and entry source', () => {
  it('Facebook CTWA ad: stores referral, source fb, free window', async () => {
    const waId = nextCustomer();
    const referral = P.fbAdReferral('AD-FB-1', 'Winter Sale 20% off');
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'Info?', referral }));
    await settle(adapters);
    const c = await convo(waId);
    expect(c?.entry_source).toBe('fb');
    expect(c?.referral).toMatchObject({ source_id: 'AD-FB-1', headline: 'Winter Sale 20% off', ctwa_clid: referral.ctwa_clid });
    const hours = ((c?.free_window_expires_at as Date).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71);
    expect(hours).toBeLessThanOrEqual(72);
    expect(sentTo(waId)).toHaveLength(1);
  });

  it('Instagram CTWA ad: source ig', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'Info?', referral: P.igAdReferral('AD-IG-1') }));
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ entry_source: 'ig' });
  });

  it('TikTok-style message (no referral): source tiktok, no free window', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'Hi, I saw your ad on TikTok' }));
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ entry_source: 'tiktok', referral: null, free_window_expires_at: null });
  });
});

describe('media messages', () => {
  it.each([
    ['audio', true],
    ['image', undefined],
    ['video', undefined],
  ] as const)('stores %s with media info', async (kind, voice) => {
    const waId = nextCustomer();
    await postSigned(app, P.customerMedia(ids, { from: waId, name: 'X', kind, voice, caption: kind === 'image' ? 'yeh' : undefined }));
    await settle(adapters);
    const [m] = await msgs(waId);
    expect(m?.type).toBe(kind);
    expect((m?.media as { id?: string }).id).toBeTruthy();
    if (kind === 'audio') expect((m?.media as { voice?: boolean }).voice).toBe(true);
    if (kind === 'image') expect(m?.body).toBe('yeh');
  });
});

describe('owner echo (takeover from WhatsApp Business app)', () => {
  it('stores the owner message, switches to human, and the AI stays silent afterwards', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    expect(sentTo(waId)).toHaveLength(1);

    const echo = await postSigned(app, P.ownerEcho(ids, { to: waId, body: 'Ji main owner hoon, batayein' }));
    expect(echo.status).toBe(200);
    const c = await convo(waId);
    expect(c).toMatchObject({ mode: 'human', mode_reason: 'owner_echo' });
    expect(c?.last_owner_msg_at).toBeTruthy();

    const owner = (await msgs(waId)).filter((m) => m.sender === 'owner');
    expect(owner).toHaveLength(1);
    expect(owner[0]).toMatchObject({ direction: 'out', body: 'Ji main owner hoon, batayein' });

    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'acha theek hai' }));
    await settle(adapters);
    expect(sentTo(waId)).toHaveLength(1); // still only the first reply

    const [change] = await q("SELECT * FROM event_log WHERE kind = 'mode_change' AND conversation_id = $1", [c?.id]);
    expect(change?.data).toMatchObject({ from: 'ai', to: 'human', reason: 'owner_echo' });
  });

  it('echo for a brand-new chat (owner messages first) creates it in human mode', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.ownerEcho(ids, { to: waId, body: 'Salam, aap ka order ready hai' }));
    expect(await convo(waId)).toMatchObject({ mode: 'human' });
  });

  it('an echo carrying a wamid we sent through the API is ignored (not a takeover)', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    const ourWamid = sentTo(waId)[0]?.wamid as string;
    await postSigned(app, P.ownerEcho(ids, { to: waId, body: FIXED_TEST_REPLY, wamid: ourWamid }));
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
  });

  it('race guard: if mode turns human before sending, the AI reply is dropped', async () => {
    const waId = nextCustomer();
    const c = await conversations.upsertOnCustomerMessage(waId, 'X', new Date());
    // Owner takes over after the reply was triggered but before it is sent.
    await conversations.setMode(c.id, 'human', 'owner_echo');
    await replyToCustomer(createAdapters(), c.id, 'wamid.trigger');
    expect(sentTo(waId)).toHaveLength(0);
    const [dropped] = await q("SELECT * FROM event_log WHERE kind = 'reply_dropped' ORDER BY id DESC LIMIT 1");
    expect(dropped?.data).toMatchObject({ reason: 'mode_is_human' });
  });
});

describe('owner admin number', () => {
  it('messages from OWNER_ADMIN_NUMBER are commands: no customer chat, no AI, one command reply', async () => {
    await postSigned(app, P.customerText(ids, { from: env.OWNER_ADMIN_NUMBER, name: 'Owner', body: 'orders today' }));
    await settle(adapters);
    expect(await convo(env.OWNER_ADMIN_NUMBER)).toBeUndefined();
    expect(sentTo(env.OWNER_ADMIN_NUMBER)).toHaveLength(1);
    const [ev] = await q("SELECT * FROM event_log WHERE kind = 'admin_command' ORDER BY id DESC LIMIT 1");
    expect(ev?.data).toMatchObject({ text: 'orders today', command: { kind: 'orders_today' } });
  });
});

describe('status webhooks', () => {
  it('updates delivery status, stores pricing, and never downgrades read -> delivered', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    const wamid = sentTo(waId)[0]?.wamid as string;
    const pricing: P.PricingInput = { billable: true, pricing_model: 'PMP', category: 'service', type: 'regular' };

    await postSigned(app, P.statusUpdate(ids, { wamid, status: 'sent', recipient: waId, pricing }));
    await postSigned(app, P.statusUpdate(ids, { wamid, status: 'read', recipient: waId }));
    await postSigned(app, P.statusUpdate(ids, { wamid, status: 'delivered', recipient: waId })); // late arrival

    const [m] = await q('SELECT * FROM messages WHERE wamid = $1', [wamid]);
    expect(m).toMatchObject({ delivery_status: 'read', pricing });
  });

  it('failed status wins', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    const wamid = sentTo(waId)[0]?.wamid as string;
    await postSigned(app, P.statusUpdate(ids, { wamid, status: 'delivered', recipient: waId }));
    await postSigned(app, P.statusUpdate(ids, { wamid, status: 'failed', recipient: waId }));
    const [m] = await q('SELECT * FROM messages WHERE wamid = $1', [wamid]);
    expect(m?.delivery_status).toBe('failed');
  });

  it('status for an unknown wamid is logged, not an error', async () => {
    const res = await postSigned(app, P.statusUpdate(ids, { wamid: 'wamid.unknown', status: 'sent', recipient: '92300' }));
    expect(res.status).toBe(200);
    const [ev] = await q("SELECT * FROM event_log WHERE kind = 'status_unmatched' ORDER BY id DESC LIMIT 1");
    expect(ev?.data).toMatchObject({ wamid: 'wamid.unknown' });
  });
});

describe('history sync', () => {
  it('stores past messages with correct senders and never replies or changes mode', async () => {
    const waId = nextCustomer();
    await postSigned(
      app,
      P.historySync(ids, [
        { customer: waId, messages: [{ fromCustomer: true, body: 'price?' }, { fromCustomer: false, body: '2500' }] },
      ]),
    );
    await settle(adapters);
    const m = await msgs(waId);
    expect(m.map((r) => [r.sender, r.origin, r.body])).toEqual([
      ['customer', 'history', 'price?'],
      ['owner', 'history', '2500'],
    ]);
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
    expect(sentTo(waId)).toHaveLength(0);
  });

  it('logs when the owner declines history sharing', async () => {
    await postSigned(app, P.historyDeclined(ids));
    const [ev] = await q("SELECT * FROM event_log WHERE kind = 'history_declined' ORDER BY id DESC LIMIT 1");
    expect(JSON.stringify(ev?.data)).toContain('2593109');
  });
});

describe('batching and reliability', () => {
  it('handles one webhook containing messages from two customers', async () => {
    const a = nextCustomer();
    const b = nextCustomer();
    const pa = P.customerText(ids, { from: a, name: 'A', body: 'one' }) as { entry: unknown[] };
    const pb = P.customerText(ids, { from: b, name: 'B', body: 'two' }) as { entry: unknown[] };
    await postSigned(app, { object: 'whatsapp_business_account', entry: [...pa.entry, ...pb.entry] });
    await settle(adapters);
    expect(sentTo(a)).toHaveLength(1);
    expect(sentTo(b)).toHaveLength(1);
  });

  it('retries a rate-limited Graph API send and still delivers exactly one reply', async () => {
    const waId = nextCustomer();
    graph.failNext(1, 429, 'send');
    await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    expect(sentTo(waId)).toHaveLength(1);
    expect((await msgs(waId)).filter((m) => m.sender === 'ai')).toHaveLength(1);
  });

  it('a 5xx on send is not retried (duplicate risk): logs reply_failed, stores no fake AI message', async () => {
    const waId = nextCustomer();
    graph.failNext(1, 503, 'send');
    const res = await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    expect(res.status).toBe(200);
    expect((await msgs(waId)).filter((m) => m.sender === 'ai')).toHaveLength(0);
    const [ev] = await q("SELECT * FROM event_log WHERE kind = 'reply_failed' ORDER BY id DESC LIMIT 1");
    expect(ev).toBeTruthy();
  });

  it('strips NUL characters instead of failing forever on Meta retries', async () => {
    const waId = nextCustomer();
    const res = await postSigned(app, P.customerText(ids, { from: waId, name: 'X', body: 'he\u0000llo' }));
    await settle(adapters);
    expect(res.status).toBe(200);
    expect((await msgs(waId))[0]?.body).toBe('hello');
  });

  it('a reaction is stored but gets no reply', async () => {
    const waId = nextCustomer();
    const payload = P.customerText(ids, { from: waId, name: 'X', body: '' }) as {
      entry: { changes: { value: { messages: Record<string, unknown>[] } }[] }[];
    };
    const msg = payload.entry[0]!.changes[0]!.value.messages[0]!;
    delete msg.text;
    msg.type = 'reaction';
    msg.reaction = { message_id: 'wamid.some', emoji: '👍' };
    await postSigned(app, payload);
    await settle(adapters);
    expect((await msgs(waId))[0]).toMatchObject({ type: 'reaction', body: '👍' });
    expect(sentTo(waId)).toHaveLength(0);
  });

  it('ignores webhooks addressed to a different business phone number', async () => {
    const waId = nextCustomer();
    await postSigned(app, P.customerText({ ...ids, phoneNumberId: '999999' }, { from: waId, name: 'X', body: 'hi' }));
    await settle(adapters);
    expect(await convo(waId)).toBeUndefined();
  });

  it('migrations are idempotent (second run applies nothing)', async () => {
    await expect(runMigrations('test')).resolves.toEqual([]);
  });
});
