/**
 * Printing P1 against the real DB ("test" schema): two businesses on one number. New chats start
 * without a business (as in production); LLM and classifier are scripted and counted.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Classification, ClassifierProvider } from '../../src/adapters/llm/classifier.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { businesses } from '../../src/business/registry.js';
import { env } from '../../src/config/env.js';
import { rules } from '../../src/config/rules.js';
import { executeCommand } from '../../src/core/admin.js';
import { drainBackground } from '../../src/core/background.js';
import { systemPrompt } from '../../src/core/prompt.js';
import { runMigrations } from '../../src/db/migrate.js';
import { pool, withTransaction } from '../../src/db/pool.js';
import * as conversations from '../../src/db/repos/conversations.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, requireDb, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const REPLY = '{"reply":"Ji, bataiye.","action":"reply"}';
const llm = {
  inputs: [] as CompletionInput[],
  next: REPLY,
  onCall: undefined as (() => Promise<void>) | undefined,
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    const text = llm.next;
    await llm.onCall?.();
    return { text, usage };
  },
} satisfies LLMProvider & Record<string, unknown>;
const classifier = {
  name: 'scripted',
  calls: 0,
  result: { label: 'unclear', business: null, usage: null } as Classification,
  async classify(): Promise<Classification> {
    classifier.calls++;
    return classifier.result;
  },
} satisfies ClassifierProvider & Record<string, unknown>;

const ADMIN = env.OWNER_ADMIN_NUMBER;
const HOLD = rules.handoff_rules.holding_replies;
const ASK = rules.routing.question;
const PRINTING_AD = '900000000000001';
const WOOD_AD = '900000000000002';
const alerts: string[] = [];
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextNumber = () => `9230070000${String(++n).padStart(2, '0')}`;

const repliesTo = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);
const convo = async (waId: string) => {
  const c = await conversations.findByWaId(waId);
  if (!c) throw new Error(`no chat for ${waId}`);
  return c;
};
const events = async (waId: string, kind: string) =>
  q<{ data: Record<string, unknown>; business_id: string | null }>(
    'SELECT e.data, e.business_id FROM event_log e JOIN conversations c ON c.id = e.conversation_id WHERE c.wa_id = $1 AND e.kind = $2 ORDER BY e.id',
    [waId, kind],
  );
const messageBusinesses = async (waId: string) =>
  (
    await q<{ business_id: string | null }>(
      'SELECT m.business_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.wa_id = $1 ORDER BY m.id',
      [waId],
    )
  ).map((r) => r.business_id);

async function says(waId: string, body: string, extra: Partial<P.CustomerTextInput> = {}): Promise<void> {
  expect((await postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body, ...extra }))).status).toBe(200);
  await settle(adapters);
}
async function admin(body: string): Promise<string | undefined> {
  const before = repliesTo(ADMIN).length;
  await postSigned(app, P.customerText(ids, { from: ADMIN, name: 'Owner', body }));
  await drainBackground();
  return repliesTo(ADMIN).slice(before)[0];
}

beforeAll(async () => {
  ({ graph } = await setup('unrouted'));
  const base = createAdapters();
  adapters = {
    ...base,
    llm,
    classifier,
    alerts: {
      ...base.alerts,
      sendText: async (text: string) => void alerts.push(text),
      sendHandoffAlert: async (a) => void alerts.push(`HANDOFF ${a.phone}: ${a.reason}`),
    },
  };
  app = createApp(adapters);
  (businesses.printing.adIds as Set<string>).add(PRINTING_AD);
  (businesses.printing as { aiEnabled: boolean }).aiEnabled = false; // these tests cover a business whose AI is off
  (businesses.wood.adIds as Set<string>).add(WOOD_AD);
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(() => {
  graph.reset();
  alerts.length = 0;
  llm.inputs = [];
  llm.next = REPLY;
  llm.onCall = undefined;
  classifier.calls = 0;
  classifier.result = { label: 'unclear', business: null, usage: null };
});

describe('routing a new chat', () => {
  it('wood keyword: wood AI answers with the wood prompt only, no classifier call', async () => {
    const waId = nextNumber();
    await says(waId, 'K-12 kitne ka hai?');
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
    expect(llm.inputs).toHaveLength(1);
    expect(llm.inputs[0]?.systemPrompt).toBe(systemPrompt('wood'));
    expect(classifier.calls).toBe(0);
    expect((await convo(waId)).businessId).toBe('wood');
    expect(await messageBusinesses(waId)).toEqual(['wood', 'wood']);
    expect((await events(waId, 'reply_sent'))[0]?.business_id).toBe('wood');
  });

  it('printing keyword: holding reply and the owner, never the wood AI (printing AI off)', async () => {
    const waId = nextNumber();
    await says(waId, 'bhai shirt par DTF karwana hai');
    expect(llm.inputs).toEqual([]);
    expect(classifier.calls).toBe(0);
    expect(repliesTo(waId)).toEqual([HOLD.roman_urdu]);
    expect(await convo(waId)).toMatchObject({ businessId: 'printing', mode: 'human', modeReason: 'rule:printing_ai_off' });
    expect(alerts).toEqual([`HANDOFF ${waId}: New printing enquiry`]);
  });

  it('an ad listed in ads.yaml decides the business, whatever the message says', async () => {
    const wood = nextNumber();
    await says(wood, 'Hello', { referral: P.fbAdReferral(WOOD_AD) });
    expect((await convo(wood)).businessId).toBe('wood');
    expect(repliesTo(wood)).toEqual(['Ji, bataiye.']);
    const printing = nextNumber();
    await says(printing, 'Hello', { referral: P.igAdReferral(PRINTING_AD) });
    expect((await convo(printing)).businessId).toBe('printing');
    expect(classifier.calls).toBe(0);
  });

  it('classifier decides when the keywords cannot: ONE call for both checks', async () => {
    const waId = nextNumber();
    classifier.result = { label: 'customer', business: 'wood', usage: null };
    await says(waId, 'ghar ke liye kuch khoobsurat dikhayen');
    expect(classifier.calls).toBe(1);
    expect((await convo(waId)).businessId).toBe('wood');
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
  });

  it('only "salam": asks the fixed question without the AI, then routes by the answer', async () => {
    const waId = nextNumber();
    await says(waId, 'salam');
    expect(repliesTo(waId)).toEqual([ASK.english]);
    expect(llm.inputs).toEqual([]);
    expect((await convo(waId)).businessId).toBeNull();
    await says(waId, 'wooden items chahiye');
    expect(repliesTo(waId)).toEqual([ASK.english, 'Ji, bataiye.']);
    expect((await convo(waId)).businessId).toBe('wood');
    // The messages from before the answer belong to the business too, so the AI sees the whole chat.
    expect(await messageBusinesses(waId)).toEqual(['wood', 'wood', 'wood', 'wood']);
    expect(llm.inputs[0]?.history.map((t) => t.text)).toEqual(['salam', ASK.english, 'wooden items chahiye']);
  });

  it('still unclear after the question: the owner, not the same question again', async () => {
    const waId = nextNumber();
    await says(waId, 'price kya hai?');
    await says(waId, 'jo aap ke paas hai');
    expect(repliesTo(waId)).toEqual([ASK.roman_urdu, HOLD.roman_urdu]);
    expect(await convo(waId)).toMatchObject({ businessId: null, mode: 'human', modeReason: 'rule:business_unclear' });
    expect(alerts).toHaveLength(1);
  });

  it('a complaint goes to the owner at once, without the question', async () => {
    const waId = nextNumber();
    await says(waId, 'mujhe refund chahiye, paise wapas karo');
    expect(repliesTo(waId)).toEqual([HOLD.roman_urdu]);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:refund' });
  });

  it('a failing classifier never leaves the customer without a reply', async () => {
    const waId = nextNumber();
    const original = classifier.classify;
    classifier.classify = async () => {
      throw new Error('api down');
    };
    try {
      await says(waId, 'salam');
    } finally {
      classifier.classify = original;
    }
    expect(repliesTo(waId)).toEqual([ASK.english]);
  });
});

describe('a routed chat', () => {
  it('stays in its business for weak words of the other one ("card payment")', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    await says(waId, 'card se payment ho jayegi?');
    expect((await convo(waId)).businessId).toBe('wood');
    expect(llm.inputs).toHaveLength(2);
    expect(alerts).toEqual([]);
  });

  it('moves when the customer clearly names the other business and no order is in progress', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    await says(waId, 'acha shirts par sublimation karte hain?');
    expect(await convo(waId)).toMatchObject({ businessId: 'printing', mode: 'human' });
    expect(await messageBusinesses(waId)).toEqual(['wood', 'wood', 'printing', 'printing']);
    expect((await events(waId, 'business_switched'))[0]?.data).toMatchObject({ from: 'wood', to: 'printing', by: 'keyword' });
    // Back with wood and the AI: only the wood part of the chat reaches it.
    await admin(`ai ${waId}`);
    await says(waId, 'P-10 ka rate?');
    expect(llm.inputs.at(-1)?.history.map((t) => t.text)).toEqual(['P-09 tray?', 'Ji, bataiye.', 'P-10 ka rate?']);
  });

  it('never moves with an order in progress: the owner is alerted once, the order continues', async () => {
    const waId = nextNumber();
    llm.next = '{"reply":"Naam bata dein?","action":"reply","order":{"product":"P-09 tray","quantity":2}}';
    await says(waId, 'P-09 tray 2 chahiye');
    await says(waId, 'mug bhi milega?');
    await says(waId, 'aur shirt?');
    expect((await convo(waId)).businessId).toBe('wood');
    expect(repliesTo(waId)).toHaveLength(3);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`switch ${waId} printing`);
    expect(await conversations.getOrderDraft((await convo(waId)).id, 72)).toMatchObject({ quantity: 2 });
  });

  it('tries the alert again on the next mention when sending it failed', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    const original = adapters.alerts.sendText;
    adapters.alerts.sendText = async () => {
      throw new Error('alert channel down');
    };
    try {
      await says(waId, 'tray aur shirt dono chahiye');
    } finally {
      adapters.alerts.sendText = original;
    }
    expect(alerts).toEqual([]);
    await says(waId, 'tray aur mug?');
    expect(alerts).toHaveLength(1);
  });

  it('alerts the owner when one message names both businesses', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    await says(waId, 'tray aur shirt dono chahiye');
    expect((await convo(waId)).businessId).toBe('wood');
    expect(alerts).toHaveLength(1);
  });

  it("moves on a click on the other business's ad", async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    await says(waId, 'Hello', { referral: P.fbAdReferral(PRINTING_AD) });
    expect((await convo(waId)).businessId).toBe('printing');
  });
});

describe('owner command "switch"', () => {
  it('moves the chat, and says so when there is nothing to do', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    expect(await admin(`switch ${waId} printing`)).toContain('ab printing mein');
    expect((await convo(waId)).businessId).toBe('printing');
    expect(await admin(`switch ${waId} printing`)).toContain('pehle se printing');
    await admin(`take ${waId}`);
    expect(await admin(`switch ${waId} wood`)).toContain(`ai ${waId}`); // still with the owner: says how to give it back
    expect(await admin('switch 923009999999 wood')).toContain('koi chat nahi mila');
    expect(await admin(`switch ${waId} shoes`)).toContain('Business samajh nahi aaya');
  });

  it('a reply being written for the old business is not sent', async () => {
    const waId = nextNumber();
    llm.onCall = async () => {
      llm.onCall = undefined;
      // Run directly: admin() waits for background work, which includes this very reply.
      await withTransaction((tx) => executeCommand({ kind: 'switch', number: waId, business: 'printing' }, tx));
    };
    await says(waId, 'is ka rate? P-09');
    expect(await events(waId, 'reply_superseded')).toHaveLength(1);
    expect((await events(waId, 'business_set_by_owner'))[0]?.data).toMatchObject({ to: 'printing', by: 'owner' });
    expect(repliesTo(waId)).not.toContain('Ji, bataiye.');
    // The owner's choice stands, although the message itself names a wood code.
    expect((await convo(waId)).businessId).toBe('printing');
    expect(repliesTo(waId)).toHaveLength(1);
  });

  it('is ignored from any other number', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray?');
    await says(waId, `switch ${waId} printing`);
    expect((await convo(waId)).businessId).toBe('wood');
  });
});

describe('database', () => {
  it('orders today: one total, split per business when both have orders', async () => {
    await says(nextNumber(), 'P-09 tray?');
    const id = (await q<{ id: string }>('SELECT id FROM conversations LIMIT 1'))[0]?.id;
    await q(
      `INSERT INTO orders (conversation_id, quantity, source, business_id)
       VALUES ($1, 2, 'organic', 'wood'), ($1, 5, 'organic', 'printing')`,
      [id],
    );
    expect(await admin('orders today')).toBe(
      'Aaj 2 orders, total 7 pieces.\nprinting: 1 order, total 5 pieces\nwood: 1 order, total 2 pieces',
    );
  });

  it('every table has Row Level Security and no policy', async () => {
    const tables = await q<{ relname: string; relrowsecurity: boolean }>(
      `SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'test'::regnamespace AND relkind = 'r'`,
    );
    expect(tables.length).toBeGreaterThanOrEqual(14);
    expect(tables.filter((t) => !t.relrowsecurity).map((t) => t.relname)).toEqual([]);
    expect(await q(`SELECT policyname FROM pg_policies WHERE schemaname = 'test'`)).toEqual([]);
  });

  it("Supabase's public role reads no rows, even with table access granted", async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('GRANT USAGE ON SCHEMA "test" TO anon');
      await client.query('GRANT SELECT ON ALL TABLES IN SCHEMA "test" TO anon');
      expect((await client.query('SELECT 1 FROM "test".messages LIMIT 1')).rowCount).toBe(1);
      await client.query('SET LOCAL ROLE anon');
      const tables = await client.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname = 'test'`);
      for (const { tablename: table } of tables.rows) {
        expect((await client.query(`SELECT 1 FROM "test".${table} LIMIT 1`)).rowCount).toBe(0);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  // Last: rebuilds the schema as it was before this phase.
  it('the migration gives everything stored before it to wood', async () => {
    requireDb();
    const dir = resolve('src/db/migrations');
    const client = await pool.connect();
    try {
      await client.query('DROP SCHEMA "test" CASCADE');
      await client.query('CREATE SCHEMA "test"');
      await client.query('SET search_path TO "test"');
      await client.query('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      for (const file of readdirSync(dir).sort().filter((f) => f < '007')) {
        await client.query(readFileSync(resolve(dir, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      }
      await client.query("INSERT INTO conversations (wa_id) VALUES ('923001112222')");
      await client.query(
        `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at) VALUES (1, 'w1', 'in', 'customer', 'text', 'hi', now())`,
      );
      await client.query("INSERT INTO orders (conversation_id, quantity, source) VALUES (1, 3, 'organic')");
      await client.query("INSERT INTO event_log (conversation_id, kind) VALUES (1, 'reply_sent'), (NULL, 'admin_command')");
      await client.query(
        "INSERT INTO message_costs (wamid, recipient, billable, category, type, priced_at) VALUES ('w1', '923001112222', true, 'service', 'regular', now())",
      );
    } finally {
      client.release();
    }
    expect(await runMigrations('test')).toEqual(['007_business_id.sql', '008_chat_memory.sql', '009_limits.sql', '010_order_alerts.sql', '011_llm_usage_detail.sql']);
    for (const table of ['conversations', 'messages', 'orders', 'message_costs']) {
      expect(await q(`SELECT business_id FROM "test".${table}`)).toEqual([{ business_id: 'wood' }]);
    }
    expect(await q('SELECT kind, business_id FROM "test".event_log ORDER BY id')).toEqual([
      { kind: 'reply_sent', business_id: 'wood' },
      { kind: 'admin_command', business_id: null },
    ]);
    // An order from before the owner alerts must not send one.
    expect(await q('SELECT quantity, owner_alerted_at IS NOT NULL AS told FROM "test".orders')).toEqual([{ quantity: 3, told: true }]);
  });
});
