/**
 * Phase 5B against the real DB ("test" schema), scripted LLM and the mock classifier (counted):
 * who the bot answers. Mirrors the approved test list.
 */
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import { MockClassifier } from '../../src/adapters/llm/classifier.js';
import type { Completion, CompletionInput, LLMProvider } from '../../src/adapters/llm/types.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { pool } from '../../src/db/pool.js';
import * as audience from '../../src/db/repos/audience.js';
import type { FakeGraph } from '../../simulator/fakeGraph.js';
import * as P from '../../simulator/payloads.js';
import { ids, postSigned, q, settle, setup } from './helpers.js';

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, thinkingTokens: 0, model: 'scripted' };
const llm = {
  calls: 0,
  async complete(_input: CompletionInput): Promise<Completion> {
    llm.calls++;
    return { text: '{"reply":"Ji, bataiye.","action":"reply"}', usage };
  },
} satisfies LLMProvider & Record<string, unknown>;

const ADMIN = env.OWNER_ADMIN_NUMBER;
let app: Express;
let graph: FakeGraph;
let adapters: Adapters;
let classifier: MockClassifier;
let n = 0;
const nextNumber = () => `9230060000${String(++n).padStart(2, '0')}`;

const repliesTo = (to: string) => graph.outbound.filter((o) => o.kind === 'text' && o.to === to).map((o) => o.body);
const ownerAlerts = () => graph.outbound.filter((o) => o.to === ADMIN);
const convo = async (waId: string) =>
  (await q<{ mode: string; mode_reason: string | null }>('SELECT mode, mode_reason FROM conversations WHERE wa_id=$1', [waId]))[0];
const storedCount = async (waId: string) =>
  Number(
    (await q<{ n: string }>('SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.wa_id = $1', [waId]))[0]?.n,
  );

async function says(waId: string, body: string, extra: Partial<P.CustomerTextInput> = {}): Promise<void> {
  const res = await postSigned(app, P.customerText(ids, { from: waId, name: 'Test', body, ...extra }));
  expect(res.status).toBe(200);
  await settle(adapters);
}
async function admin(body: string): Promise<string | undefined> {
  const before = repliesTo(ADMIN).length;
  await postSigned(app, P.customerText(ids, { from: ADMIN, name: 'Owner', body }));
  await drainBackground();
  return repliesTo(ADMIN).slice(before)[0];
}
async function syncContacts(items: P.ContactSyncInput[]): Promise<void> {
  const res = await postSigned(app, P.contactSync(ids, items));
  expect(res.status).toBe(200);
  await drainBackground();
}

/** The owner was quiet for 3 hours: the chat returns to the AI and its queued reply job runs. */
async function autoReturnAndReply(waId: string): Promise<void> {
  const { runAutoReturn } = await import('../../src/core/mode.js');
  const { processDueJobs } = await import('../../src/core/replyWorker.js');
  await runAutoReturn(new Date(Date.now() + 3 * 3_600_000));
  expect(await convo(waId)).toMatchObject({ mode: 'ai', mode_reason: 'auto_return' });
  expect(await processDueJobs(adapters, new Date(Date.now() + 4 * 3_600_000))).toBeGreaterThanOrEqual(1);
  await drainBackground();
}

function build(): void {
  classifier = new MockClassifier();
  adapters = { ...createAdapters(), llm, classifier };
  app = createApp(adapters);
}

beforeAll(async () => {
  ({ graph } = await setup());
  build();
});
afterAll(async () => {
  await drainBackground();
  await graph?.close();
  await pool.end();
});
beforeEach(() => {
  graph.reset();
  llm.calls = 0;
  classifier.calls = 0;
});
afterEach(async () => {
  await drainBackground();
});

describe('Phase 5B approved tests', () => {
  it('1. FB ad referral message -> reply, no classifier call', async () => {
    const waId = nextNumber();
    await says(waId, 'Hello', { referral: P.fbAdReferral() });
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
    expect(classifier.calls).toBe(0);
    expect(await audience.getVerdict(waId)).toMatchObject({ kind: 'customer', decidedBy: 'ad' });
  });

  it('2. new number "K-12 kitne ka hai?" -> reply, no classifier call', async () => {
    const waId = nextNumber();
    await says(waId, 'K-12 kitne ka hai?');
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
    expect(classifier.calls).toBe(0);
    expect(await audience.getVerdict(waId)).toMatchObject({ kind: 'customer', decidedBy: 'keyword', detail: 'K-12' });
  });

  it('3. new number "assalam o alaikum" -> classifier runs ONCE (unclear = customer), replies', async () => {
    const waId = nextNumber();
    await says(waId, 'assalam o alaikum');
    await says(waId, 'aap kaise hain'); // second turn: stored verdict reused
    expect(classifier.calls).toBe(1);
    expect(repliesTo(waId)).toHaveLength(2);
    expect(await audience.getVerdict(waId)).toMatchObject({ kind: 'customer', decidedBy: 'classifier', detail: 'unclear' });
  });

  it('4. new number "bhai shaam ko ghar aa jana" -> no reply, mode human, no alert', async () => {
    const waId = nextNumber();
    await says(waId, 'bhai shaam ko ghar aa jana');
    expect(repliesTo(waId)).toEqual([]);
    expect(llm.calls).toBe(0);
    expect(classifier.calls).toBe(1);
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'not_customer' });
    expect(ownerAlerts()).toEqual([]);
    // Never read-marked either (the owner reads personal chats themselves).
    expect(graph.outbound.filter((o) => o.kind === 'read' || o.kind === 'read_typing')).toEqual([]);
    // Later messages: still silent, no second classifier call.
    await says(waId, 'aur sunao');
    expect(repliesTo(waId)).toEqual([]);
    expect(classifier.calls).toBe(1);
  });

  it('5. saved contact, normal message -> no reply (message still stored)', async () => {
    const waId = nextNumber();
    await syncContacts([{ phone: waId, action: 'add', name: 'Ammi' }]);
    await says(waId, 'D-15 ki price?');
    expect(repliesTo(waId)).toEqual([]);
    expect(classifier.calls).toBe(0);
    expect(await storedCount(waId)).toBe(1);
  });

  it('6. saved contact with ad referral -> reply (and later messages too)', async () => {
    const waId = nextNumber();
    await syncContacts([{ phone: waId, action: 'add', name: 'Cousin' }]);
    await says(waId, 'Is this available?', { referral: P.igAdReferral() });
    await says(waId, 'aur size?');
    expect(repliesTo(waId)).toHaveLength(2);
    expect(classifier.calls).toBe(0);
  });

  it('6b. contact removed from the phone -> no longer skipped', async () => {
    const waId = nextNumber();
    await syncContacts([{ phone: waId, action: 'add', name: 'Old' }]);
    await syncContacts([{ phone: waId, action: 'remove' }]);
    await says(waId, 'P-10 ka rate?');
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
  });

  it('7. ignore command, then message -> no reply; after a restart still ignored', async () => {
    const waId = nextNumber();
    expect(await admin(`ignore ${waId}`)).toContain('ignore');
    await says(waId, 'K-12 kitne ka hai?');
    expect(repliesTo(waId)).toEqual([]);

    // "Restart": fresh adapters/app, startup seed runs again (seed list without this number).
    build();
    await audience.seedIgnored(['923009990000']);
    await says(waId, 'hello? price?');
    expect(repliesTo(waId)).toEqual([]);

    // unignore -> answered again, and a startup seed containing it does not re-ignore it.
    expect(await admin(`unignore ${waId}`)).toContain('unignore');
    await audience.seedIgnored([waId]);
    await says(waId, 'rate?');
    expect(repliesTo(waId)).toEqual(['Ji, bataiye.']);
  });

  it('8. group message -> no reply, nothing stored', async () => {
    const waId = nextNumber();
    await says(waId, 'K-12 kitne ka hai?', { groupId: 'GROUP123' });
    expect(repliesTo(waId)).toEqual([]);
    expect(await storedCount(waId)).toBe(0);
    expect(classifier.calls).toBe(0);
  });

  it('owner "ai <number>" on a personal chat makes it a customer: the AI answers from then on', async () => {
    const waId = nextNumber();
    await says(waId, 'bhai shaam ko ghar aa jana');
    expect(await admin(`ai ${waId}`)).toContain('ab AI ke paas');
    await says(waId, 'acha price batao');
    expect(repliesTo(waId).length).toBeGreaterThanOrEqual(1);
    expect(await audience.getVerdict(waId)).toMatchObject({ kind: 'customer', decidedBy: 'owner' });
  });

  it('a personal chat is never auto-returned to the AI', async () => {
    const waId = nextNumber();
    await says(waId, 'ammi ne bulaya hai');
    const { runAutoReturn } = await import('../../src/core/mode.js');
    await runAutoReturn(new Date(Date.now() + 3 * 3_600_000)); // 3 hours of owner silence
    expect(await convo(waId)).toMatchObject({ mode: 'human', mode_reason: 'not_customer' });
  });

  it('a saved contact is not answered when the chat auto-returns after the owner goes quiet', async () => {
    const waId = nextNumber();
    await syncContacts([{ phone: waId, action: 'add', name: 'Ammi' }]);
    await postSigned(app, P.ownerEcho(ids, { to: waId, body: 'ji ammi' }));
    await drainBackground();
    await says(waId, 'price pooch rahi thi khala'); // left unanswered by the owner
    await autoReturnAndReply(waId);
    expect(repliesTo(waId)).toEqual([]);
    expect(llm.calls).toBe(0);
    expect(classifier.calls).toBe(0);
  });

  it('an ignored number is not answered when the chat auto-returns', async () => {
    const waId = nextNumber();
    await admin(`ignore ${waId}`);
    await postSigned(app, P.ownerEcho(ids, { to: waId, body: 'baad mein baat karte hain' }));
    await drainBackground();
    await says(waId, 'K-12 kitne ka hai?');
    await autoReturnAndReply(waId);
    expect(repliesTo(waId)).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  it('a number ignored while the reply is being written gets nothing', async () => {
    const waId = nextNumber();
    const original = llm.complete;
    llm.complete = async (input) => {
      await audience.setIgnored(waId, true);
      return original(input);
    };
    try {
      await says(waId, 'K-12 kitne ka hai?');
    } finally {
      llm.complete = original;
    }
    expect(llm.calls).toBe(1);
    expect(repliesTo(waId)).toEqual([]);
  });

  it('a chat the AI already answered before Phase 5B is a customer without any check', async () => {
    const waId = nextNumber();
    await says(waId, 'K-12?'); // AI replies
    await q('DELETE FROM number_audience WHERE wa_id = $1', [waId]); // as if from before 5B
    await says(waId, 'theek hai bhai');
    expect(classifier.calls).toBe(0);
    expect(await audience.getVerdict(waId)).toMatchObject({ kind: 'customer', decidedBy: 'existing_chat' });
  });
});
