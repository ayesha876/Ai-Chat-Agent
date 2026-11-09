/**
 * Phase 4 against the real DB ("test" schema), no Gemini: handoff rules, mode switching
 * (auto-return), echo-based owner takeover cancelling the pending reply, and race guards.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import type { AlertProvider, HandoffAlert } from '../../src/adapters/alerts/types.js';
import type { MessagingProvider } from '../../src/adapters/messaging/types.js';
import { createApp } from '../../src/app.js';
import { rules } from '../../src/config/rules.js';
import { drainBackground } from '../../src/core/background.js';
import { runAutoReturn } from '../../src/core/mode.js';
import { pool } from '../../src/db/pool.js';
import * as replyJobs from '../../src/db/repos/replyJobs.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const llm = {
  inputs: [] as CompletionInput[],
  async complete(input: CompletionInput): Promise<Completion> {
    llm.inputs.push(input);
    return { text: '{"reply":"Ji, bataiye.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

/** Runs right after the Graph API accepted a text, before we store its wamid (the race window). */
let afterGraphAccepted: ((to: string, body: string) => Promise<void>) | null = null;
/** Owner alerts: recorded; the next `alertFailures` calls throw (alert channel down). */
const alertCalls: HandoffAlert[] = [];
let alertFailures = 0;

let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let n = 0;
const nextCustomer = () => `9230040000${String(++n).padStart(2, '0')}`;
const HOLD = rules.handoff_rules.holding_replies;

const texts = (waId: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === waId).map((o) => o.body);
const convo = async (waId: string) =>
  (await q<{ id: string; mode: string; mode_reason: string }>('SELECT * FROM conversations WHERE wa_id=$1', [waId]))[0];
const events = (waId: string, kind: string) =>
  q<{ data: Record<string, unknown> }>(
    `SELECT e.data FROM event_log e JOIN conversations c ON c.id = e.conversation_id
      WHERE c.wa_id = $1 AND e.kind = $2 ORDER BY e.id`,
    [waId, kind],
  );
const globalEvents = (kind: string) =>
  q<{ data: Record<string, unknown> }>('SELECT data FROM event_log WHERE kind = $1 ORDER BY id', [kind]);

const send = (waId: string, body: string) => postSigned(app, P.customerText(ids, { from: waId, name: 'Hina', body }));
const ownerTypes = (waId: string, body: string) => postSigned(app, P.ownerEcho(ids, { to: waId, body }));
async function says(waId: string, body: string): Promise<void> {
  await send(waId, body);
  await settle(adapters);
}
/** Pretends the owner's takeover and last message happened `minutes` ago. */
const ageOwnerActivity = (waId: string, minutes: number) =>
  q(
    `UPDATE conversations SET mode_changed_at = now() - make_interval(mins => $2),
            last_owner_msg_at = CASE WHEN last_owner_msg_at IS NULL THEN NULL ELSE now() - make_interval(mins => $2) END
      WHERE wa_id = $1`,
    [waId, minutes],
  );

beforeAll(async () => {
  ({ graph } = await setup());
  const base = createAdapters();
  const messaging: MessagingProvider = {
    sendText: async (to, body, replyTo) => {
      const res = await base.messaging.sendText(to, body, replyTo);
      if (afterGraphAccepted) await afterGraphAccepted(to, body);
      return res;
    },
    sendTemplate: (...a) => base.messaging.sendTemplate(...a),
    markReadWithTyping: (w) => base.messaging.markReadWithTyping(w),
    markRead: (w) => base.messaging.markRead(w),
  };
  const alerts: AlertProvider = {
    sendHandoffAlert: async (a) => {
      alertCalls.push(a);
      if (alertFailures > 0) {
        alertFailures--;
        throw new Error('alert channel down');
      }
    },
    sendText: (t) => base.alerts.sendText(t),
  };
  adapters = { ...base, llm, messaging, alerts };
  app = createApp(adapters);
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(() => {
  graph.reset();
  llm.inputs.length = 0;
  afterGraphAccepted = null;
  alertCalls.length = 0;
  alertFailures = 0;
});
afterEach(async () => {
  await drainBackground();
});

describe('handoff rules (no LLM call)', () => {
  it('refund in Roman Urdu: holding reply in Roman Urdu, chat to owner, LLM never called', async () => {
    const waId = nextCustomer();
    await says(waId, 'mujhe refund chahiye, product kharab hai');
    expect(llm.inputs).toHaveLength(0);
    expect(texts(waId)).toEqual([HOLD.roman_urdu]);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:refund' });
    expect((await events(waId, 'rule_triggered'))[0]?.data).toMatchObject({ rule: 'refund', language: 'roman_urdu' });
    expect((await events(waId, 'reply_sent'))[0]?.data).toMatchObject({ source: 'rule', rule: 'refund', action: 'handoff' });
    expect((await events(waId, 'mode_change'))[0]?.data).toMatchObject({ to: 'human', reason: 'rule:refund' });
  });

  it('Urdu script and English customers get the holding reply in their script', async () => {
    const u = nextCustomer();
    await says(u, 'مالک سے بات کروائیں');
    expect(texts(u)).toEqual([HOLD.urdu]);
    const e = nextCustomer();
    await says(e, 'This is a scam, I want to talk to a human');
    expect(texts(e)).toEqual([HOLD.english]);
    expect(await convo(e)).toMatchObject({ mode_reason: 'rule:human_request' });
  });

  it('a rule phrase anywhere in a burst: still ONE holding reply', async () => {
    const waId = nextCustomer();
    await send(waId, 'salam');
    await send(waId, 'price?');
    await send(waId, 'wholesale rate bhi bata dein');
    await settle(adapters);
    expect(texts(waId)).toEqual([HOLD.roman_urdu]);
    expect(await convo(waId)).toMatchObject({ mode_reason: 'rule:wholesale' });
  });

  it('"are you a human?" is NOT a rule: the AI answers', async () => {
    const waId = nextCustomer();
    await says(waId, 'are you a human?');
    expect(llm.inputs).toHaveLength(1);
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
  });

  it('empty holding reply = silent handoff (nothing sent, owner still alerted)', async () => {
    const saved = HOLD.roman_urdu;
    HOLD.roman_urdu = '';
    try {
      const waId = nextCustomer();
      await says(waId, 'paise wapas karo');
      expect(texts(waId)).toEqual([]);
      expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:refund' });
    } finally {
      HOLD.roman_urdu = saved;
    }
  });

  it('"refund policy kya hai?" is a normal question (rule "unless"): the AI answers', async () => {
    const waId = nextCustomer();
    await says(waId, 'aap ki refund policy kya hai?');
    expect(llm.inputs).toHaveLength(1);
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
  });

  it('the owner alert is retried if the alert channel fails, and the handoff still happens', async () => {
    const waId = nextCustomer();
    alertFailures = 2;
    await says(waId, 'ye fraud hai');
    expect(alertCalls).toHaveLength(3);
    expect(alertCalls[0]).toMatchObject({ phone: waId, reason: 'Complaint, damaged/wrong product, or angry customer' });
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:complaint' });
    expect(await events(waId, 'handoff_alert_failed')).toHaveLength(0);
  });

  it('alert channel down for good: handoff still happens and a handoff_alert_failed row is left to re-send', async () => {
    const waId = nextCustomer();
    alertFailures = 99;
    await says(waId, 'bulk order chahiye');
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:wholesale' });
    expect((await events(waId, 'handoff_alert_failed'))[0]?.data).toMatchObject({ alert: { phone: waId } });
  });

  it('after a rule handoff the AI stays silent', async () => {
    const waId = nextCustomer();
    await says(waId, 'refund');
    graph.reset();
    await says(waId, 'hello??');
    expect(texts(waId)).toEqual([]);
    expect(llm.inputs).toHaveLength(0);
  });
});

describe('echo-based owner takeover', () => {
  it('owner typing during the debounce window cancels the pending AI reply', async () => {
    const waId = nextCustomer();
    await send(waId, 'COD hai?');
    const id = Number((await convo(waId))?.id);
    expect(await replyJobs.find(id)).not.toBeNull();
    await ownerTypes(waId, 'Ji COD hai');
    expect(await replyJobs.find(id)).toBeNull();
    expect((await events(waId, 'reply_cancelled'))[0]?.data).toMatchObject({ reason: 'owner_echo' });
    await settle(adapters);
    expect(texts(waId)).toEqual([]);
    expect(llm.inputs).toHaveLength(0);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_echo' });
  });

  it('customer messages while the owner has the chat are stored but get no AI reply', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Assalam o alaikum, kaise madad karoon?');
    await says(waId, 'price batayein');
    expect(texts(waId)).toEqual([]);
    expect(await replyJobs.find(Number((await convo(waId))?.id))).toBeNull();
  });
});

describe('race guards', () => {
  it("Meta echoing OUR message before we stored its wamid is not mistaken for an owner takeover", async () => {
    const waId = nextCustomer();
    afterGraphAccepted = async (to, body) => {
      await ownerTypes(to, body); // echo of the AI's own text, arriving in the race window
    };
    await says(waId, 'hi');
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
    expect((await globalEvents('owner_echo_ignored')).some((e) => e.data.reason === 'ai_send_in_flight')).toBe(true);
    const stored = await q<{ sender: string }>(
      "SELECT m.sender FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.wa_id=$1 AND m.body='Ji, bataiye.'",
      [waId],
    );
    expect(stored.map((s) => s.sender)).toEqual(['ai']);
  });

  it('owner typing at the exact moment our reply goes out: both sent, owner keeps the chat, overlap flagged', async () => {
    const waId = nextCustomer();
    afterGraphAccepted = async (to) => {
      afterGraphAccepted = null;
      await ownerTypes(to, 'Main dekh raha hoon');
    };
    await says(waId, 'hi');
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_echo' });
    expect(await events(waId, 'reply_overlapped_owner')).toHaveLength(1);
  });

  it('an AI handoff never overwrites the owner\'s takeover reason', async () => {
    const waId = nextCustomer();
    await send(waId, 'refund chahiye');
    await ownerTypes(waId, 'Ji bataiye kya masla hai');
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'owner_echo' });
    expect(texts(waId)).toEqual([]);
  });
});

describe('mode switching: auto-return to the AI', () => {
  const quiet = rules.mode.auto_return_minutes;

  it('owner quiet for auto_return_minutes: chat returns to the AI, which answers the waiting customer', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Ji, main hoon');
    await send(waId, 'aur delivery charges?'); // owner never answered this
    await ageOwnerActivity(waId, quiet + 1);

    expect(await runAutoReturn()).toBeGreaterThanOrEqual(1);
    expect(await convo(waId)).toMatchObject({ mode: 'ai', mode_reason: 'auto_return' });
    expect((await events(waId, 'mode_change')).at(-1)?.data).toMatchObject({
      from: 'human',
      to: 'ai',
      reason: 'auto_return',
      previousReason: 'owner_echo',
      replyQueued: true,
    });
    await settle(adapters);
    expect(texts(waId)).toEqual(['Ji, bataiye.']);
    // The AI sees the owner's message as part of the chat.
    expect(llm.inputs[0]?.history.map((h) => [h.sender, h.text])).toEqual([
      ['owner', 'Ji, main hoon'],
      ['customer', 'aur delivery charges?'],
    ]);
  });

  it('nothing waiting: returns to the AI but sends nothing', async () => {
    const waId = nextCustomer();
    await send(waId, 'price?');
    await ownerTypes(waId, '1450 ka hai'); // owner answered
    await ageOwnerActivity(waId, quiet + 1);
    await runAutoReturn();
    await settle(adapters);
    expect(await convo(waId)).toMatchObject({ mode: 'ai' });
    expect(texts(waId)).toEqual([]);
  });

  it('owner still active (quiet for less than the limit): stays with the owner', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Ji');
    await ageOwnerActivity(waId, quiet - 5);
    await runAutoReturn();
    expect(await convo(waId)).toMatchObject({ mode: 'human' });
  });

  it('the owner writing again resets the clock (an old takeover with a fresh message stays human)', async () => {
    const waId = nextCustomer();
    await ownerTypes(waId, 'Ji');
    await ageOwnerActivity(waId, quiet + 30);
    await ownerTypes(waId, 'Abhi check karta hoon');
    await runAutoReturn();
    expect(await convo(waId)).toMatchObject({ mode: 'human' });
  });

  it('a rule/AI handoff the owner never answered is NOT given back by default', async () => {
    const waId = nextCustomer();
    await says(waId, 'refund chahiye');
    await ageOwnerActivity(waId, quiet + 10);
    await runAutoReturn();
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:refund' });
  });

  it('...not even after the owner replied: the owner may be handling it by phone (reason is kept)', async () => {
    const waId = nextCustomer();
    await says(waId, 'refund chahiye');
    await ownerTypes(waId, 'Ji, main call karta hoon');
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:refund' }); // not overwritten
    await ageOwnerActivity(waId, quiet + 1);
    await runAutoReturn();
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'rule:refund' });
  });

  it('a TECHNICAL handoff (e.g. Gemini down) returns to the AI after the quiet period', async () => {
    const waId = nextCustomer();
    await send(waId, 'price?');
    await q("UPDATE conversations SET mode = 'human', mode_reason = 'ai_llm_error' WHERE wa_id = $1", [waId]);
    await replyJobs.remove(Number((await convo(waId))?.id));
    await ageOwnerActivity(waId, quiet + 1);
    await runAutoReturn();
    expect(await convo(waId)).toMatchObject({ mode: 'ai', mode_reason: 'auto_return' });
    await settle(adapters);
    expect(texts(waId)).toEqual(['Ji, bataiye.']); // the waiting "price?" finally gets answered
  });

  it('auto_return_unanswered_handoffs: true also returns unanswered handoffs', async () => {
    const saved = rules.mode.auto_return_unanswered_handoffs;
    rules.mode.auto_return_unanswered_handoffs = true;
    try {
      const waId = nextCustomer();
      await says(waId, 'bulk order chahiye');
      await ageOwnerActivity(waId, quiet + 1);
      await runAutoReturn();
      expect(await convo(waId)).toMatchObject({ mode: 'ai' });
    } finally {
      rules.mode.auto_return_unanswered_handoffs = saved;
    }
  });

  it('auto_return_minutes: 0 turns it off', async () => {
    const saved = rules.mode.auto_return_minutes;
    rules.mode.auto_return_minutes = 0;
    try {
      const waId = nextCustomer();
      await ownerTypes(waId, 'Ji');
      await ageOwnerActivity(waId, 10_000);
      expect(await runAutoReturn()).toBe(0);
      expect(await convo(waId)).toMatchObject({ mode: 'human' });
    } finally {
      rules.mode.auto_return_minutes = saved;
    }
  });
});
