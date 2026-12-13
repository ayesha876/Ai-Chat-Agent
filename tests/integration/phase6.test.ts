/**
 * Phase 6 against the real DB ("test" schema), no Gemini: completed orders are saved in the
 * same transaction as the sent confirmation (outbox), then the sheet writer appends them to
 * the CSV sheet with retries, no duplicates, and an owner alert if the sheet stays down.
 */
import { readFile, rm } from 'node:fs/promises';
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import type { AlertProvider } from '../../src/adapters/alerts/types.js';
import type { OrderRow, SheetsProvider } from '../../src/adapters/sheets/types.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { alertNewOrders } from '../../src/core/orderAlerts.js';
import { MAX_ATTEMPTS, writePendingOrders } from '../../src/core/sheetWriter.js';
import { pool } from '../../src/db/pool.js';
import * as ordersRepo from '../../src/db/repos/orders.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const llm = {
  queue: [] as string[],
  async complete(_input: CompletionInput): Promise<Completion> {
    return { text: llm.queue.shift() ?? '{"reply":"Ji, bataiye.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

const FULL = { name: 'Sana Tariq', phone: '0333-7654321', city: 'Lahore', address: 'House 21, Street 4, Johar Town', quantity: 2, product: 'Hair Oil' };
const complete = (o: object = FULL, reply = 'Order confirm ho gaya!') =>
  JSON.stringify({ reply, action: 'order_complete', order: o });

/** Sheet wrapper: the next `failures` calls throw (sheet down); appended rows are recorded. */
const sheetCtl = { failures: 0, appended: [] as OrderRow[] };
const alertTexts: string[] = [];
const HOUR_MS = 3_600_000;

let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextCustomer = () => `9230060000${String(++n).padStart(2, '0')}`;

const texts = (waId: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === waId);
const orderRows = (waId: string) =>
  q<Record<string, unknown>>(
    'SELECT o.* FROM orders o JOIN conversations c ON c.id = o.conversation_id WHERE c.wa_id = $1 ORDER BY o.id',
    [waId],
  );
async function says(waId: string, body: string, referral?: P.ReferralInput): Promise<void> {
  await postSigned(app, P.customerText(ids, { from: waId, name: 'Sana', body, referral }));
  await settle(adapters);
}
const csv = async () => {
  try {
    return await readFile(env.ORDERS_CSV_PATH, 'utf8');
  } catch {
    return '';
  }
};
/** Only this test's orders are written (earlier ones are marked written first). */
const onlyNewOrders = () => q("UPDATE orders SET sheet_status = 'written' WHERE sheet_status = 'pending'");

beforeAll(async () => {
  ({ graph } = await setup());
  const base = createAdapters();
  const csvSheet = base.sheets;
  if (!csvSheet) throw new Error('these tests need SHEETS_PROVIDER=csv');
  const sheets: SheetsProvider = {
    hasOrder: (id) => csvSheet.hasOrder(id),
    appendOrder: async (row) => {
      if (sheetCtl.failures > 0) {
        sheetCtl.failures--;
        throw new Error('sheet unavailable');
      }
      sheetCtl.appended.push(row);
      await csvSheet.appendOrder(row);
    },
  };
  const alerts: AlertProvider = {
    sendHandoffAlert: (a) => base.alerts.sendHandoffAlert(a),
    sendText: async (t) => {
      alertTexts.push(t);
    },
  };
  adapters = { ...base, llm, sheets, alerts };
  app = createApp(adapters);
  await rm(env.ORDERS_CSV_PATH, { force: true });
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
  await rm(env.ORDERS_CSV_PATH, { force: true });
});
beforeEach(() => {
  graph.reset();
  llm.queue.length = 0;
  sheetCtl.failures = 0;
  sheetCtl.appended.length = 0;
  alertTexts.length = 0;
});
afterEach(async () => {
  await drainBackground();
  await q('DROP TRIGGER IF EXISTS orders_fail ON orders');
});

describe('orders outbox: saved with the confirmation', () => {
  it('order_complete -> one pending order row tied to the sent confirmation', async () => {
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'haan confirm kar dein', P.fbAdReferral('120000000000777'));

    const [sent] = texts(waId);
    expect(sent?.body).toBe('Order confirm ho gaya!');
    const rows = await orderRows(waId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reply_wamid: sent?.wamid,
      name: 'Sana Tariq',
      phone: '923337654321',
      phone_source: 'customer',
      city: 'Lahore',
      address: 'House 21, Street 4, Johar Town',
      product: 'Hair Oil',
      quantity: 2,
      source: expect.stringMatching(/^(fb|meta_ad)$/),
      ad_id: '120000000000777',
      handled_by: 'ai',
      sheet_status: 'pending',
    });
    const [msg] = await q('SELECT * FROM messages WHERE wamid = $1', [sent?.wamid]);
    expect(msg).toMatchObject({ sender: 'ai', body: 'Order confirm ho gaya!' });
  });

  it('DB fails while saving: neither the message nor the order is half-saved, and the owner is told', async () => {
    const waId = nextCustomer();
    await q(`CREATE OR REPLACE FUNCTION orders_fail_fn() RETURNS trigger AS $$
             BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
    await q('CREATE TRIGGER orders_fail BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION orders_fail_fn()');
    llm.queue.push(complete());
    await says(waId, 'confirm');

    const [sent] = texts(waId);
    expect(sent?.body).toBe('Order confirm ho gaya!'); // it was already sent
    expect(await orderRows(waId)).toHaveLength(0);
    expect(await q('SELECT 1 FROM messages WHERE wamid = $1', [sent?.wamid])).toHaveLength(0); // rolled back together
    expect(alertTexts.some((t) => t.startsWith('Could not save order details'))).toBe(true);
  });

  it('incomplete order (fields missing) is not written to the sheet', async () => {
    const waId = nextCustomer();
    llm.queue.push(complete({ name: 'Ali', quantity: 1 }));
    await says(waId, 'confirm');
    expect(await orderRows(waId)).toHaveLength(0);
    expect(alertTexts.some((t) => t.includes('is missing: city, address'))).toBe(true);
  });

  it('details and order in one message: the customer confirms first, and "hn" / "ok" afterwards adds no second order', async () => {
    const waId = nextCustomer();
    const ask = JSON.stringify({ reply: 'Hair Oil x2, Lahore. Kya sab theek hai?', action: 'reply', order: FULL });
    llm.queue.push(complete(), ask);
    await says(waId, '2 Hair Oil chahiye. Sana Tariq, 0333-7654321, Lahore, House 21, Street 4, Johar Town');
    expect(texts(waId).map((o) => o.body)).toEqual(['Hair Oil x2, Lahore. Kya sab theek hai?']);
    expect(await orderRows(waId)).toHaveLength(0);

    llm.queue.push(complete());
    await says(waId, 'hn');
    expect(await orderRows(waId)).toHaveLength(1);

    llm.queue.push(complete(FULL, 'Ji, order note hai.'));
    await says(waId, 'hn');
    expect(await orderRows(waId)).toHaveLength(1);
    expect(texts(waId).at(-1)?.body).toBe('Ji, order note hai.');
  });

  it('the same confirmation can never create two orders', async () => {
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);
    const again = await ordersRepo.insertPending({
      conversationId: Number(row?.conversation_id),
      replyWamid: String(row?.reply_wamid),
      order: { name: 'X' },
      source: 'organic',
      adId: null,
      handledBy: 'ai', businessId: 'wood',
    });
    expect(again).toBeNull();
    expect(await orderRows(waId)).toHaveLength(1);
  });
});

describe('sheet writer', () => {
  it('writes pending orders to the CSV once and marks them written', async () => {
    await onlyNewOrders();
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);

    expect(await writePendingOrders(adapters)).toBe(1);
    expect(await writePendingOrders(adapters)).toBe(0); // nothing left
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'written' });
    const lines = (await csv()).split(/\r\n/).filter((l) => l.startsWith(`${row?.id},`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(',Sana Tariq,923337654321,Lahore,"House 21, Street 4, Johar Town",Hair Oil,2,organic,,ai');
  });

  it('crash after appending but before marking written: not appended twice', async () => {
    await onlyNewOrders();
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);
    const order = (await ordersRepo.duePending(new Date(), 50)).find((o) => o.id === Number(row?.id));
    await adapters.sheets?.appendOrder({ ...(await import('../../src/core/sheetWriter.js')).toSheetRow(order!) });
    sheetCtl.appended.length = 0;

    expect(await writePendingOrders(adapters)).toBe(1);
    expect(sheetCtl.appended).toHaveLength(0);
    expect((await csv()).split(/\r\n/).filter((l) => l.startsWith(`${row?.id},`))).toHaveLength(1);
  });

  it('sheet down: retried later with a delay, then written', async () => {
    await onlyNewOrders();
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    sheetCtl.failures = 1;

    expect(await writePendingOrders(adapters)).toBe(0);
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'pending', sheet_attempts: 1, last_error: 'sheet unavailable' });
    expect(await writePendingOrders(adapters)).toBe(0); // not due yet (30s delay)
    expect(await writePendingOrders(adapters, new Date(Date.now() + HOUR_MS))).toBe(1);
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'written' });
  });

  it(`still failing after ${MAX_ATTEMPTS} tries: marked failed, owner gets the full order`, async () => {
    await onlyNewOrders();
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);
    sheetCtl.failures = 100;

    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await writePendingOrders(adapters, new Date(Date.now() + (i + 1) * HOUR_MS));
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'failed', sheet_attempts: MAX_ATTEMPTS });
    const alert = alertTexts.find((t) => t.startsWith(`Order #${row?.id} could not be written`));
    expect(alert).toContain('Sana Tariq, 923337654321, Lahore, House 21, Street 4, Johar Town, Hair Oil x2');
    expect(alertTexts.filter((t) => t.startsWith(`Order #${row?.id}`))).toHaveLength(1);
  });
});

describe('sheet writer: owner alert on the last attempt', () => {
  it('alert fails too: the order stays pending (not silently failed) and is alerted later', async () => {
    await onlyNewOrders();
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);
    sheetCtl.failures = 100;
    const realSend = adapters.alerts.sendText;
    adapters.alerts.sendText = async () => {
      throw new Error('alert channel down');
    };
    try {
      for (let i = 0; i < MAX_ATTEMPTS + 1; i++) await writePendingOrders(adapters, new Date(Date.now() + (i + 1) * HOUR_MS));
    } finally {
      adapters.alerts.sendText = realSend;
    }
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'pending' });

    await writePendingOrders(adapters, new Date(Date.now() + 100 * HOUR_MS)); // alert channel back
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'failed' });
    expect(alertTexts.filter((t) => t.startsWith(`Order #${row?.id} could not be written`))).toHaveLength(1);
  });
});

describe('owner alert for every completed order', () => {
  const newOrderAlerts = () => alertTexts.filter((t) => t.startsWith('Naya order #'));
  beforeEach(() => q('UPDATE orders SET owner_alerted_at = now() WHERE owner_alerted_at IS NULL'));

  it('one alert per order, also without any sheet', async () => {
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const [row] = await orderRows(waId);
    const noSheet = { ...adapters, sheets: null };

    expect(await writePendingOrders(noSheet)).toBe(0);
    // Two servers run for a moment during a deploy: still one alert.
    expect((await Promise.all([alertNewOrders(noSheet), alertNewOrders(noSheet)])).sort()).toEqual([0, 1]);
    expect(await alertNewOrders(noSheet, new Date(Date.now() + HOUR_MS))).toBe(0);
    expect(newOrderAlerts()).toHaveLength(1);
    expect(newOrderAlerts()[0]).toContain(`Naya order #${row?.id} (`);
    expect(newOrderAlerts()[0]).toContain('Address: House 21, Street 4, Johar Town, Lahore');
    expect(newOrderAlerts()[0]).toContain(`WhatsApp chat: ${waId}`);
    expect((await orderRows(waId))[0]).toMatchObject({ sheet_status: 'pending', owner_alerted_at: expect.any(Date) });
  });

  it('a failed alert is tried again until it goes out', async () => {
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    const realSend = adapters.alerts.sendText;
    adapters.alerts.sendText = async () => {
      throw new Error('alert channel down');
    };
    try {
      for (let i = 0; i < 12; i++) expect(await alertNewOrders(adapters, new Date(Date.now() + i * HOUR_MS))).toBe(0);
    } finally {
      adapters.alerts.sendText = realSend;
    }
    expect((await orderRows(waId))[0]).toMatchObject({ owner_alerted_at: null, alert_attempts: 12 });
    expect(await alertNewOrders(adapters)).toBe(0); // waits before the next try
    expect(await alertNewOrders(adapters, new Date(Date.now() + 13 * HOUR_MS))).toBe(1);
    expect(newOrderAlerts()).toHaveLength(1);
  });

  it('no "new order" alert while details are missing', async () => {
    llm.queue.push(complete({ name: 'Ali', quantity: 1 }));
    await says(nextCustomer(), 'confirm');
    expect(await alertNewOrders(adapters)).toBe(0);
    expect(newOrderAlerts()).toEqual([]);
  });
});

describe('admin: orders today reads the orders table', () => {
  it('counts orders completed through the AI', async () => {
    await q('DELETE FROM orders');
    const waId = nextCustomer();
    llm.queue.push(complete());
    await says(waId, 'confirm');
    await postSigned(app, P.customerText(ids, { from: env.OWNER_ADMIN_NUMBER, name: 'Owner', body: 'orders today' }));
    await drainBackground();
    expect(texts(env.OWNER_ADMIN_NUMBER).map((o) => o.body)).toEqual(['Aaj 1 order, total 2 pieces.']);
  });
});
