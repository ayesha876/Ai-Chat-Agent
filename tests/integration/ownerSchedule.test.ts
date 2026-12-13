/**
 * Rules over several messages, ad details, TikTok, unfinished orders and the daily summary against
 * the real DB ("test" schema), a scripted model and the fake Graph API.
 */
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { formatHandoffAlert } from '../../src/adapters/alerts/whatsapp.js';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { businesses } from '../../src/business/registry.js';
import { rules } from '../../src/config/rules.js';
import { notifyAbandonedOrders } from '../../src/core/abandonedOrders.js';
import { drainBackground } from '../../src/core/background.js';
import { sendDailySummary } from '../../src/core/dailySummary.js';
import { pool } from '../../src/db/pool.js';
import * as conversations from '../../src/db/repos/conversations.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 100, outputTokens: 10, cachedTokens: 80, thinkingTokens: 0, model: 'scripted' };
const HOLD = rules.handoff_rules.holding_replies.roman_urdu;
const MINUTE = 60_000;
const AD = '900000000000077';

interface Step {
  reply: string;
  action?: string;
  order?: object;
}
const llm = {
  inputs: [] as CompletionInput[],
  steps: [] as Step[],
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    return { text: JSON.stringify({ action: 'reply', ...(llm.steps.shift() ?? { reply: 'Ji, bataiye.' }) }), usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

const alerts: string[] = [];
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextNumber = () => `9230070000${String(++n).padStart(2, '0')}`;
const lastReply = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).at(-1)?.body;

async function says(waId: string, body: string, steps: Step[] = [], referral?: P.ReferralInput): Promise<string | undefined> {
  llm.steps = steps;
  await postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body, referral }));
  await settle(adapters);
  return lastReply(waId);
}
const convo = async (waId: string) => {
  const c = await conversations.findByWaId(waId);
  if (!c) throw new Error(`no chat for ${waId}`);
  return c;
};

beforeAll(async () => {
  ({ graph } = await setup());
  const base = createAdapters();
  adapters = {
    ...base,
    llm,
    alerts: {
      ...base.alerts,
      sendText: async (text: string) => void alerts.push(text),
      sendHandoffAlert: async (a) => void alerts.push(formatHandoffAlert(a)),
    },
  };
  app = createApp(adapters);
  (businesses.wood.adIds as Set<string>).add(AD);
  (businesses.wood as { adDetails: object }).adDetails = { [AD]: { product: 'P-09 tray', offer: 'free delivery in Lahore' } };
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
});

describe('rules over several messages', () => {
  it('a discount request: the owner, no AI call', async () => {
    const waId = nextNumber();
    expect(await says(waId, 'thora kam kar dein bhai')).toBe(HOLD);
    expect(llm.inputs).toHaveLength(0);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:discount' });
  });

  it('angry twice in a row', async () => {
    const waId = nextNumber();
    expect(await says(waId, 'jawab kyun nahi de rahe aap')).toBe('Ji, bataiye.');
    expect(await says(waId, 'time waste kar rahe ho')).toBe(HOLD);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:angry_twice' });
  });

  it('the same question three times', async () => {
    const waId = nextNumber();
    await says(waId, 'P-09 ki price kya hai?');
    await says(waId, 'P-09 ki price kya hai?');
    expect((await convo(waId)).mode).toBe('ai');
    expect(await says(waId, 'P-09 ki price kya hai?')).toBe(HOLD);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:same_question' });
  });

  it('cancel after an order: the owner; without an order: the AI', async () => {
    const waId = nextNumber();
    const order = { name: 'Ali', phone: '03001234567', city: 'Lahore', address: 'House 5', quantity: 1, product: 'P-09' };
    await says(waId, 'Ji confirm', [{ reply: 'Order note ho gaya hai.', action: 'order_complete', order }]);
    expect(await says(waId, 'cancel kar dein please')).toBe(HOLD);
    expect(await convo(waId)).toMatchObject({ mode: 'human', modeReason: 'rule:order_change' });
    const other = nextNumber();
    expect(await says(other, 'cancel kar dein please')).toBe('Ji, bataiye.');
  });
});

describe('where the customer came from', () => {
  it('a TikTok link', async () => {
    const waId = nextNumber();
    await says(waId, 'Hi TikTok K-12');
    expect((await convo(waId)).entrySource).toBe('tiktok');
  });

  it('the AI is told what the ad shows', async () => {
    const waId = nextNumber();
    await says(waId, 'price?', [], P.fbAdReferral(AD));
    expect(JSON.parse(llm.inputs[0]?.notes?.split('\n')[0] ?? '{}')).toEqual({
      customer_came_from_ad: { product: 'P-09 tray', offer: 'free delivery in Lahore' },
    });
  });
});

describe('unfinished order', () => {
  beforeEach(() => q('UPDATE conversations SET draft_notified_at = now() WHERE order_draft IS NOT NULL'));
  const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

  it('one notice after 60 quiet minutes, the customer gets nothing', async () => {
    const waId = nextNumber();
    await says(waId, 'Ali, Lahore', [{ reply: 'Address bata dein?', order: { name: 'Ali', city: 'Lahore', product: 'P-09' } }]);
    const sentBefore = graph.outbound.length;
    expect(await notifyAbandonedOrders(adapters, later(30))).toBe(0);
    expect(await notifyAbandonedOrders(adapters, later(61))).toBe(1);
    expect(await notifyAbandonedOrders(adapters, later(120))).toBe(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(waId);
    expect(alerts[0]).toContain('Baqi: address, quantity');
    expect(graph.outbound).toHaveLength(sentBefore);
  });

  it('nothing for a product question, or a chat the owner has', async () => {
    const question = nextNumber();
    await says(question, 'P-09?', [{ reply: 'Ji.', order: { product: 'P-09' } }]);
    const owner = nextNumber();
    await says(owner, 'Ali, Lahore', [{ reply: 'Address?', order: { name: 'Ali', city: 'Lahore' } }]);
    await conversations.setMode((await convo(owner)).id, 'human', 'owner');
    expect(await notifyAbandonedOrders(adapters, later(61))).toBe(0);
  });

  it('nothing for a price question with only a quantity', async () => {
    const waId = nextNumber();
    await says(waId, '50 hoodies ka rate?', [{ reply: 'Kaunsa print chahiye?', order: { product: 'hoodie', quantity: 50 } }]);
    expect(await notifyAbandonedOrders(adapters, later(61))).toBe(0);
  });

  it('nothing while the customer waits for us', async () => {
    const waId = nextNumber();
    await says(waId, 'Ali, Lahore', [{ reply: 'Address?', order: { name: 'Ali', city: 'Lahore' } }]);
    const { id } = await convo(waId);
    await q(
      `INSERT INTO messages (conversation_id, wamid, direction, sender, type, body, sent_at)
       VALUES ($1, $2, 'in', 'customer', 'text', 'House 5', now() + interval '1 minute')`, // later than the reply, even if the clocks differ
      [id, P.newWamid()],
    );
    expect(await notifyAbandonedOrders(adapters, later(61))).toBe(0);
  });

  it('nothing when the owner wrote in the chat after the details', async () => {
    const waId = nextNumber();
    await says(waId, 'Ali, Lahore', [{ reply: 'Address?', order: { name: 'Ali', city: 'Lahore' } }]);
    await q('UPDATE conversations SET last_owner_msg_at = now() + interval \'1 second\' WHERE wa_id = $1', [waId]);
    expect(await notifyAbandonedOrders(adapters, later(61))).toBe(0);
  });

  it('a failed notice is tried again', async () => {
    const waId = nextNumber();
    await says(waId, 'Ali, Lahore', [{ reply: 'Address?', order: { name: 'Ali', city: 'Lahore' } }]);
    const send = adapters.alerts.sendText;
    adapters.alerts.sendText = async () => {
      throw new Error('down');
    };
    try {
      expect(await notifyAbandonedOrders(adapters, later(61))).toBe(0);
    } finally {
      adapters.alerts.sendText = send;
    }
    expect(await notifyAbandonedOrders(adapters, later(62))).toBe(1);
  });
});

describe('daily summary', () => {
  /** `hour` o'clock in Karachi (UTC+5) on the day after today's Karachi date. */
  const tomorrowAt = (hour: number, days = 1) => {
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(new Date());
    return new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000 + (hour - 5) * 3_600_000);
  };

  it("yesterday's figures once, from 9 o'clock on", async () => {
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(new Date());
    expect(await sendDailySummary(adapters, tomorrowAt(8))).toBe(false);
    expect(await sendDailySummary(adapters, tomorrowAt(10))).toBe(true);
    expect(await sendDailySummary(adapters, tomorrowAt(11))).toBe(false);
    const summary = alerts.find((a) => a.startsWith('Daily summary'));
    expect(summary).toContain(`Daily summary ${today}`);
    expect(summary).toMatch(new RegExp(`${businesses.wood.brandName}: \\d+ chats, 1 orders, 1 pieces`));
    expect(summary).toMatch(/Aap ke paas: \d+ \(\d+%\): .*discount 1/);
    expect(summary).toMatch(/AI: \d+ replies, \d+ calls, \d+ tokens \(110 per call\), cache 80%/);
    // Every AI call of the day is counted, also those whose answer was not sent.
    const [usage] = await q<{ calls: string }>(
      `SELECT sum(calls) AS calls FROM llm_usage WHERE business_id = 'wood' AND created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi'`,
    );
    expect(summary).toContain(`${usage?.calls} calls`);
  });

  it('nothing after a quiet day', async () => {
    expect(await sendDailySummary(adapters, tomorrowAt(10, 30))).toBe(false);
    expect(alerts).toEqual([]);
  });
});
