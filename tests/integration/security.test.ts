/** Printing P5 against the real DB ("test" schema): limits, deletion of old text and webhook safety. No API calls. */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatHandoffAlert } from '../../src/adapters/alerts/whatsapp.js';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import { createApp } from '../../src/app.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { inboundLimiter } from '../../src/core/rateLimit.js';
import { refreshSummary } from '../../src/core/summary.js';
import { pool } from '../../src/db/pool.js';
import * as llmUsage from '../../src/db/repos/llmUsage.js';
import { deleteOldText } from '../../src/db/repos/retention.js';
import { logger } from '../../src/logger.js';
import type { CompletionInput } from '../../src/adapters/llm/types.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const HOLD = rules.handoff_rules.holding_replies;
const { limits } = rules;
const usage = { inputTokens: 900, outputTokens: 100, cachedTokens: 0, thinkingTokens: 0, model: 'scripted', calls: 2 };
const llm = {
  inputs: [] as CompletionInput[],
  async complete(input: CompletionInput) {
    llm.inputs.push(input);
    return { text: JSON.stringify({ reply: 'Ji, bataiye.', action: 'reply' }), usage };
  },
};
const alerts: string[] = [];
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextNumber = () => `9230090000${String(++n).padStart(2, '0')}`;
const repliesTo = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);
const post = (waId: string, body: string) => postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body }));
async function says(waId: string, body: string): Promise<string | undefined> {
  expect((await post(waId, body)).status).toBe(200);
  await settle(adapters);
  return repliesTo(waId).at(-1);
}
const chat = async (waId: string) => {
  const [c] = await q<{ id: string; mode: string; mode_reason: string | null }>('SELECT id, mode, mode_reason FROM conversations WHERE wa_id = $1', [waId]);
  if (!c) throw new Error(`no chat for ${waId}`);
  return { ...c, id: Number(c.id) };
};

/** Calls and tokens as the daily limits see them. */
const usedToday = (calls: number, tokens: number) => ({ calls, inputTokens: tokens, outputTokens: 0, cachedTokens: 0, costUsd: 0 });

beforeAll(async () => {
  ({ graph } = await setup());
  const base = createAdapters();
  adapters = {
    ...base,
    llm,
    alerts: {
      sendText: async (text: string) => void alerts.push(text),
      sendHandoffAlert: async (a) => void alerts.push(`HANDOFF ${formatHandoffAlert(a)}`),
    },
  };
  app = createApp(adapters);
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(async () => {
  graph.reset();
  inboundLimiter.reset();
  alerts.length = 0;
  llm.inputs = [];
  await q('DELETE FROM llm_usage');
  await q('DELETE FROM cost_alerts');
});
afterEach(() => void vi.restoreAllMocks());

describe('webhook', () => {
  const big = (bytes: number) => ({ object: 'whatsapp_business_account', entry: [], pad: 'x'.repeat(bytes) });

  it('accepts a signed 2 MB request and logs its size', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect((await postSigned(app, big(2_000_000))).status).toBe(200);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ bytes: expect.any(Number) }), 'large webhook request');
  });

  it('a large request with a forged signature is rejected and not stored', async () => {
    const [before] = await q<{ n: string }>('SELECT count(*) AS n FROM webhook_events');
    expect((await postSigned(app, big(2_000_000), `sha256=${'a'.repeat(64)}`)).status).toBe(401);
    expect((await q<{ n: string }>('SELECT count(*) AS n FROM webhook_events'))[0]).toEqual(before);
  });

  it('rejects more than 3 MB without showing any detail', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const res = await postSigned(app, big(3_200_000));
    expect(res.status).toBe(413);
    expect(res.text).not.toMatch(/error|stack|node_modules|at /i);
    expect(warn).toHaveBeenCalled();
  });
});

describe('too many messages', () => {
  it('messages above the limit are stored, not given to the AI, and the owner hears once', async () => {
    const waId = nextNumber();
    for (let i = 0; i < limits.messages_per_minute_per_customer; i++) inboundLimiter.check(waId, Date.now());
    await post(waId, 'FLOOD tray 1');
    await post(waId, 'FLOOD tray 2');
    await settle(adapters);
    expect(repliesTo(waId)).toEqual([]);
    expect(await q('SELECT body, over_limit FROM messages WHERE conversation_id = $1 ORDER BY id', [(await chat(waId)).id])).toEqual([
      { body: 'FLOOD tray 1', over_limit: true },
      { body: 'FLOOD tray 2', over_limit: true },
    ]);
    expect(alerts).toHaveLength(1);

    inboundLimiter.reset(); // a minute later
    expect(await says(waId, 'P-09 tray ka rate?')).toBe('Ji, bataiye.');
    expect(JSON.stringify(llm.inputs)).not.toContain('FLOOD');
  });
});

describe('too many messages: the owner notice', () => {
  const flood = async (waId: string) => {
    for (let i = 0; i < limits.messages_per_minute_per_customer; i++) inboundLimiter.check(waId, Date.now());
    await post(waId, 'one more');
  };

  it('a failed notice is tried again, and an hour after the last notice there is a new one', async () => {
    const waId = nextNumber();
    vi.spyOn(adapters.alerts, 'sendText').mockRejectedValueOnce(new Error('down'));
    await flood(waId);
    expect(alerts).toHaveLength(0);
    await flood(waId);
    expect(alerts).toHaveLength(1);

    await q("UPDATE event_log SET created_at = created_at - interval '50 minutes' WHERE conversation_id = $1", [(await chat(waId)).id]);
    await flood(waId);
    expect(alerts).toHaveLength(1);
    await q("UPDATE event_log SET created_at = created_at - interval '50 minutes' WHERE conversation_id = $1", [(await chat(waId)).id]);
    await flood(waId);
    expect(alerts).toHaveLength(2);
  });

  it('the same message delivered again by Meta does not count', async () => {
    const waId = nextNumber();
    const check = vi.spyOn(inboundLimiter, 'check');
    const payload = P.customerText(ids, { from: waId, name: 'Test', body: 'P-09 tray?' });
    for (let i = 0; i < 3; i++) await postSigned(app, payload);
    await settle(adapters);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('daily AI limits', () => {
  it('the day starts at midnight in Pakistan', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray ka rate?');
    const { id } = await chat(waId);
    await q("UPDATE llm_usage SET calls = 7, created_at = '2026-12-08T18:59:00Z'"); // 23:59 in Karachi
    const callsAt = (now: string) => llmUsage.callsToday(id, new Date(now), rules.admin.timezone);
    expect(await callsAt('2026-12-08T18:59:30Z')).toBe(7);
    expect(await callsAt('2026-12-08T19:00:30Z')).toBe(0);
  });

  it('no summary at the limit; a failed summary counts as a call', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray ka rate?');
    const { id } = await chat(waId);
    await q(
      `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at, business_id)
       SELECT $1, 'sum' || g, 'in', 'customer', 'text', 'line ' || g, now(), 'wood' FROM generate_series(1, 25) g`,
      [id],
    );
    const summarize = vi.spyOn(adapters.summarizer, 'summarize').mockRejectedValue(new Error('down'));
    await q('DELETE FROM llm_usage');
    await refreshSummary(adapters, id);
    expect(await llmUsage.callsToday(id, new Date(), rules.admin.timezone)).toBe(1);
    await llmUsage.record(id, usedToday(limits.ai_calls_per_customer_per_day, 0));
    await refreshSummary(adapters, id);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('counts the calls and tokens of every reply', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray ka rate?');
    expect(await q('SELECT conversation_id, business_id, calls, tokens FROM llm_usage')).toEqual([
      { conversation_id: String((await chat(waId)).id), business_id: 'wood', calls: 2, tokens: 1000 },
    ]);
  });

  it('a failed AI call counts too', async () => {
    const waId = nextNumber();
    vi.spyOn(llm, 'complete').mockRejectedValue(new Error('down'));
    await says(waId, 'P-09 tray ka rate?');
    expect(await llmUsage.callsToday((await chat(waId)).id, new Date(), rules.admin.timezone)).toBe(2);
  });

  it('one customer at the limit goes to the owner, the others are still answered', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray ka rate?');
    await llmUsage.record((await chat(waId)).id, usedToday(limits.ai_calls_per_customer_per_day, 10));
    llm.inputs = [];
    expect(await says(waId, 'aur K-12 kitne ka hai?')).toBe(HOLD.roman_urdu);
    expect(llm.inputs).toEqual([]);
    expect(await chat(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:customer_ai_limit' });
    expect(alerts).toEqual([expect.stringContaining('HANDOFF')]);
    expect(await says(nextNumber(), 'P-09 tray ka rate?')).toBe('Ji, bataiye.');
  });

  it("yesterday's calls do not count", async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 tray ka rate?');
    await llmUsage.record((await chat(waId)).id, usedToday(1000, limits.ai_tokens_per_day));
    await q("UPDATE llm_usage SET created_at = now() - interval '25 hours'");
    expect(await says(waId, 'aur K-12 kitne ka hai?')).toBe('Ji, bataiye.');
  });

  it('all chats together: one alert at 80%, and at 100% the AI stops', async () => {
    const [a, b, c] = [nextNumber(), nextNumber(), nextNumber()];
    await says(a, 'P-09 tray ka rate?');
    await llmUsage.record((await chat(a)).id, usedToday(1, limits.ai_tokens_per_day * 0.8));
    expect(await says(b, 'P-09 tray ka rate?')).toBe('Ji, bataiye.');
    expect(await says(b, 'aur K-12 kitne ka hai?')).toBe('Ji, bataiye.');
    expect(alerts).toEqual([expect.stringContaining('80%')]);

    await llmUsage.record((await chat(a)).id, usedToday(1, limits.ai_tokens_per_day * 0.2));
    llm.inputs = [];
    const classify = vi.spyOn(adapters.classifier, 'classify');
    expect(await says(c, 'salam, kya haal hai')).toBe(HOLD.roman_urdu);
    expect(llm.inputs).toEqual([]);
    expect(classify).not.toHaveBeenCalled();
    expect(await chat(c)).toMatchObject({ mode: 'human', mode_reason: 'rule:daily_ai_limit' });
    expect(alerts.filter((t) => t.includes('poori ho gayi'))).toHaveLength(1);
  });
});

describe('text older than the limit is deleted', () => {
  it('everywhere, but orders and newer chats stay', async () => {
    const [oldChat, newChat] = [nextNumber(), nextNumber()];
    await says(oldChat, 'OLDTEXT P-09 tray ka rate?');
    await says(newChat, 'NEWTEXT P-09 tray ka rate?');
    const { id } = await chat(oldChat);
    const old = "now() - interval '91 days'";
    await q(`UPDATE messages SET sent_at = ${old} WHERE conversation_id = $1`, [id]);
    await q(
      `UPDATE conversations SET summary = 'OLDTEXT', summary_until_id = (SELECT max(id) FROM messages WHERE conversation_id = $1),
         quotes = '[{"note":"OLDTEXT"}]', quotes_updated_at = ${old}, order_draft = '{"name":"OLDTEXT"}', order_draft_updated_at = ${old}
       WHERE id = $1`,
      [id],
    );
    await q(`UPDATE webhook_events SET received_at = ${old} WHERE raw::text LIKE '%OLDTEXT%'`);
    await q(`INSERT INTO event_log (conversation_id, kind, data, created_at) VALUES ($1, 'ai_handoff', '{"aiReply":"OLDTEXT","costUsd":0.5}', ${old})`, [id]);
    await q(`INSERT INTO admin_commands (wamid, text, command, reply, created_at) VALUES ('old', 'status 0300', 'status', 'OLDTEXT', ${old})`);
    await q(`INSERT INTO orders (conversation_id, name, quantity, source, business_id, created_at) VALUES ($1, 'Order OLDNAME', 2, 'organic', 'wood', ${old})`, [id]);

    await deleteOldText(limits.retention_days);

    for (const table of ['messages', 'conversations', 'webhook_events', 'event_log', 'admin_commands']) {
      expect(await q(`SELECT 1 FROM ${table} t WHERE t::text LIKE '%OLDTEXT%'`), table).toEqual([]);
    }
    expect(await q('SELECT name, quantity FROM orders WHERE conversation_id = $1', [id])).toEqual([{ name: 'Order OLDNAME', quantity: 2 }]);
    expect(await q("SELECT data FROM event_log WHERE kind = 'ai_handoff' AND conversation_id = $1", [id])).toEqual([{ data: { costUsd: 0.5 } }]);
    expect(await q("SELECT 1 FROM messages WHERE body LIKE 'NEWTEXT%'")).toHaveLength(1);
    expect(await q("SELECT 1 FROM webhook_events WHERE raw::text LIKE '%NEWTEXT%'")).toHaveLength(1);
    // The customer can simply write again.
    expect(await says(oldChat, 'K-12 kitne ka hai?')).toBe('Ji, bataiye.');
    expect(Object.values(await deleteOldText(limits.retention_days))).toEqual([0, 0, 0, 0, 0]);
  });
});

describe('owner commands from a stranger', () => {
  it.each(['pause', 'waiting', 'orders today'])('"%s" is only a customer message', async (command) => {
    const waId = nextNumber();
    await says(waId, command);
    expect(await q('SELECT ai_paused FROM bot_settings')).toEqual([{ ai_paused: false }]);
    expect(await q('SELECT 1 FROM admin_commands WHERE text = $1', [command])).toEqual([]);
    expect(await q('SELECT body FROM messages WHERE conversation_id = $1 AND sender = $2', [(await chat(waId)).id, 'customer'])).toEqual([{ body: command }]);
  });
});
