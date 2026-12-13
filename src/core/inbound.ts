/**
 * Handles each parsed webhook event: stores it, applies takeover state, and
 * decides whether the AI should reply.
 *
 * Idempotency: the dedupe insert and all of its side effects (referral, mode
 * change, reply job) commit in ONE transaction. If anything fails, everything rolls back
 * and Meta's retry processes the message again from scratch.
 */
import type { Adapters } from '../adapters/index.js';
import { businessForAd } from '../business/routing.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import { withTransaction } from '../db/pool.js';
import * as audienceRepo from '../db/repos/audience.js';
import * as conversations from '../db/repos/conversations.js';
import { logEvent } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import * as replyJobs from '../db/repos/replyJobs.js';
import type {
  ContactSyncEvent,
  CustomerMessageEvent,
  HistoryEvent,
  InboundEvent,
  OwnerEchoEvent,
} from '../webhook/types.js';
import { handleAdminMessage } from './admin.js';
import { type InboundGate, inboundGate } from './audience.js';
import { assignBusiness } from './businessRouter.js';
import { detectEntrySource, mentionsTikTok, opensFreeWindow } from './entrySource.js';
import { isInFlight } from './inflight.js';
import { notifyRateLimited } from './ownerNotices.js';
import { inboundLimiter } from './rateLimit.js';
import { handleStatus } from './statusEvents.js';

const HOUR_MS = 3_600_000;

/** Message types that are stored but never answered (a reaction is not a question). */
const NO_REPLY_TYPES = new Set(['reaction', 'unsupported', 'system', 'errors', 'ephemeral']);

async function handleCustomerMessage(adapters: Adapters, e: CustomerMessageEvent): Promise<void> {
  // Phase 5B: the bot never answers in groups (nothing stored, no conversation created).
  if (e.groupId) {
    await logEvent('group_message_ignored', null, { wamid: e.wamid, groupId: e.groupId, from: e.from });
    return;
  }
  // Owner's personal number = admin channel (commands), never a customer chat and never sent to the AI.
  if (e.from === env.OWNER_ADMIN_NUMBER) return handleAdminMessage(adapters, e);

  const receivedAt = new Date(); // debounce runs on our clock, not Meta's (retries can arrive late)
  const result = await withTransaction(async (tx) => {
    const convo = await conversations.upsertOnCustomerMessage(e.from, e.profileName, e.timestamp, tx);
    const isNew = await messages.insertIfNew(
      {
        conversationId: convo.id,
        wamid: e.wamid,
        direction: 'in',
        sender: 'customer',
        type: e.type,
        body: e.text,
        media: e.media,
        contextWamid: e.contextWamid,
        raw: e.raw,
        sentAt: e.timestamp,
      },
      tx,
    );
    // Only new messages count, not the ones Meta delivers again.
    const limit = isNew ? inboundLimiter.check(e.from, receivedAt.getTime()) : null;
    if (limit) await messages.markOverLimit(e.wamid, tx);
    if (isNew && e.referral) {
      const source = detectEntrySource(e.referral);
      const freeUntil = opensFreeWindow(e.referral)
        ? new Date(e.timestamp.getTime() + rules.entry_points.free_window_hours * HOUR_MS)
        : null;
      await conversations.setReferral(convo.id, source, e.referral, freeUntil, tx);
      // An ad listed in a business's ads.yaml decides the business, also for a chat that had another one.
      const adBusiness = businessForAd(e.referral.source_id);
      if (adBusiness) await assignBusiness(convo, adBusiness, 'ad', tx);
    }
    if (isNew && !e.referral && mentionsTikTok(e.text)) await conversations.setTikTokSource(convo.id, tx);
    // Phase 5B: ignored numbers and saved contacts are stored but not answered; an ad click
    // always makes the number a customer.
    const gate: InboundGate = isNew
      ? await inboundGate(e.from, Boolean(e.referral), e.referral?.headline ?? e.referral?.source_url ?? null, tx)
      : { reply: true };
    // Debounce: schedule (or push back) the ONE reply for this turn, atomically with storing
    // the message, so a crash can never store a message without a pending reply.
    const replies = isNew && !limit && gate.reply && convo.mode === 'ai' && !NO_REPLY_TYPES.has(e.type);
    if (replies) {
      await replyJobs.schedule(
        convo.id,
        e.wamid,
        receivedAt,
        { quietSeconds: rules.debounce.quiet_seconds, maxWaitSeconds: rules.debounce.max_wait_seconds },
        tx,
      );
    }
    return { convo, isNew, gate, limit };
  });

  const { convo, isNew, gate, limit } = result;
  if (!isNew) {
    await logEvent('duplicate_ignored', convo.id, { wamid: e.wamid });
    return;
  }
  if (!gate.reply) {
    await logEvent('reply_skipped', convo.id, { wamid: e.wamid, reason: gate.reason });
    return;
  }
  if (convo.mode !== 'ai') return; // owner is handling this chat: AI stays silent
  if (limit) return notifyRateLimited(adapters, convo, limit);
  if (NO_REPLY_TYPES.has(e.type)) {
    await logEvent('no_reply_type', convo.id, { wamid: e.wamid, type: e.type });
  }
  // The reply worker (core/replyWorker.ts) sends the reply once the customer goes quiet.
}

async function handleOwnerEcho(e: OwnerEchoEvent): Promise<void> {
  if (e.to === env.OWNER_ADMIN_NUMBER) {
    await logEvent('owner_echo_ignored', null, { wamid: e.wamid, reason: 'admin_chat' });
    return;
  }
  // Race guard: the echo of an AI message that is still being sent (wamid not stored yet)
  // is ours, not the owner typing. Its wamid is stored by the sender right after.
  if (isInFlight(e.to, e.text)) {
    await logEvent('owner_echo_ignored', null, { wamid: e.wamid, reason: 'ai_send_in_flight' });
    return;
  }

  const handled = await withTransaction(async (tx) => {
    const convo = await conversations.ensure(e.to, tx);
    // A conflict means either a retry we already applied, or a message we sent
    // through the API (not an owner takeover). Both are safe to ignore.
    const inserted = await messages.insertIfNew(
      {
        conversationId: convo.id,
        wamid: e.wamid,
        direction: 'out',
        sender: 'owner',
        type: e.type,
        body: e.text,
        media: e.media,
        raw: e.raw,
        sentAt: e.timestamp,
      },
      tx,
    );
    if (!inserted) return false;

    await conversations.touchOwnerMessage(convo.id, e.timestamp, tx);
    const previous = await conversations.setMode(convo.id, 'human', 'owner_echo', tx);
    if (previous !== 'human') {
      await logEvent('mode_change', convo.id, { from: previous, to: 'human', reason: 'owner_echo', wamid: e.wamid }, tx);
    }
    // The owner is answering: cancel the AI reply waiting in the debounce window (same transaction).
    const pending = await replyJobs.find(convo.id, tx, true);
    if (pending) {
      await replyJobs.remove(convo.id, tx);
      await logEvent('reply_cancelled', convo.id, { reason: 'owner_echo', wamid: e.wamid, generation: pending.generation }, tx);
    }
    return true;
  });

  if (!handled) {
    await logEvent('owner_echo_ignored', null, { wamid: e.wamid, reason: 'already_stored' });
  }
}

/** Keeps the saved-contacts table in step with the owner's phone (Phase 5B). */
async function handleContactSync(e: ContactSyncEvent): Promise<void> {
  let added = 0;
  let removed = 0;
  await withTransaction(async (tx) => {
    for (const c of e.contacts) {
      if (c.action === 'add') {
        await audienceRepo.upsertSavedContact(c.waId, c.name ?? null, tx);
        added++;
      } else {
        await audienceRepo.removeSavedContact(c.waId, tx);
        removed++;
      }
    }
  });
  await logEvent('contact_sync', null, { added, removed });
}

async function handleHistory(e: HistoryEvent): Promise<void> {
  let stored = 0;
  // Each insert is idempotent on wamid, so a retried chunk is safe without a transaction.
  for (const thread of e.threads) {
    const convo = await conversations.ensure(thread.customer);
    for (const m of thread.messages) {
      const fromBusiness = m.from === env.META_BUSINESS_NUMBER;
      const inserted = await messages.insertIfNew({
        conversationId: convo.id,
        wamid: m.wamid,
        direction: fromBusiness ? 'out' : 'in',
        sender: fromBusiness ? 'owner' : 'customer',
        origin: 'history',
        type: m.type,
        body: m.text,
        media: m.media,
        sentAt: m.timestamp,
      });
      if (inserted) stored++;
    }
  }
  // History is past context only: it never triggers a reply or a mode change.
  await logEvent('history_sync', null, { phase: e.phase, chunkOrder: e.chunkOrder, progress: e.progress, stored });
}

export async function handleEvent(adapters: Adapters, e: InboundEvent): Promise<void> {
  switch (e.kind) {
    case 'customer_message':
      return handleCustomerMessage(adapters, e);
    case 'owner_echo':
      return handleOwnerEcho(e);
    case 'status':
      return handleStatus(adapters, e);
    case 'history':
      return handleHistory(e);
    case 'history_error':
      return logEvent('history_declined', null, { errors: e.errors });
    case 'contact_sync':
      return handleContactSync(e);
    case 'app_state_sync':
      return logEvent('app_state_sync', null, { raw: e.raw });
    case 'account_update':
      return logEvent('account_update', null, { raw: e.raw });
    case 'unknown':
      return logEvent('unknown_webhook', null, { field: e.field });
  }
}
