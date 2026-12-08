/**
 * Mode switching: who answers the customer, the AI ("ai") or the owner ("human").
 *
 *   ai -> human : owner typed in the WhatsApp Business app (echo, core/inbound.ts),
 *                 a handoff rule matched (rule:<name>), the AI chose "handoff" (ai_handoff),
 *                 or the AI failed (ai_invalid_output, ai_llm_error, ai_send_failed, ai_job_failed).
 *   human -> ai : auto-return after the owner has been quiet `mode.auto_return_minutes`, for owner
 *                 takeovers and technical failures. Refund/complaint/"talk to a person" handoffs stay
 *                 with the owner unless mode.auto_return_unanswered_handoffs is true.
 *                 Unanswered customer messages then get a reply.
 *   owner commands: "ai <number>" (-> ai, answers unanswered messages) and "take <number>"
 *                 (-> human, cancels the pending reply, never auto-returns). See core/admin.ts.
 *
 * Every switch is a conditional single-row UPDATE, so concurrent events cannot flip a chat
 * the wrong way (e.g. an AI handoff never overwrites an owner takeover).
 */
import type { Adapters } from '../adapters/index.js';
import type { HandoffAlert } from '../adapters/alerts/types.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import { type Db, withTransaction } from '../db/pool.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logEvent, logEventSafe } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import * as replyJobs from '../db/repos/replyJobs.js';
import { logger } from '../logger.js';

const ALERT_ATTEMPTS = 3;
const ALERT_RETRY_MS = 2000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The owner must hear about a handoff: retry, then leave a durable trace if it still fails. */
async function alertOwner(adapters: Adapters, conversationId: number, alert: HandoffAlert): Promise<boolean> {
  for (let attempt = 1; attempt <= ALERT_ATTEMPTS; attempt++) {
    try {
      await adapters.alerts.sendHandoffAlert(alert);
      return true;
    } catch (err) {
      logger.error({ err, conversationId, attempt }, 'handoff alert failed');
      if (attempt < ALERT_ATTEMPTS) await sleep(env.NODE_ENV === 'test' ? 0 : ALERT_RETRY_MS * attempt);
    }
  }
  // Phase 9 (real alert channel) re-sends these from the event log.
  await logEventSafe('handoff_alert_failed', conversationId, { alert });
  return false;
}

/**
 * Switches the chat to the owner and alerts them. Returns true if it switched (false if the
 * owner already had it). Never throws: it runs after messages were already sent, so an error
 * here must not make the worker retry (and resend) the turn.
 */
export async function handOff(
  adapters: Adapters,
  convo: Conversation,
  reason: string,
  detail: string,
  lastCustomerText: string,
  orderDetails?: string,
): Promise<boolean> {
  const alert: HandoffAlert = {
    customerName: convo.customerName ?? undefined,
    phone: convo.waId,
    source: convo.entrySource,
    reason: detail,
    ...(orderDetails && { details: orderDetails }),
    summary: lastCustomerText,
  };
  let switched: boolean;
  try {
    switched = await conversations.handOffIfAi(convo.id, reason);
  } catch (err) {
    // Could not switch (DB down): still tell the owner, so the customer is not forgotten.
    logger.error({ err, conversationId: convo.id, reason }, 'handoff: could not switch mode');
    await alertOwner(adapters, convo.id, { ...alert, reason: `${detail} (AI could not hand over the chat: please check it)` });
    return false;
  }
  if (!switched) return false;
  await alertOwner(adapters, convo.id, alert);
  await logEventSafe('mode_change', convo.id, { from: 'ai', to: 'human', reason, detail });
  return true;
}

/**
 * Gives one quiet chat back to the AI and, in the SAME transaction, queues a reply for any
 * customer message the owner left unanswered (normal debounce). Returns true if switched.
 */
async function returnOne(id: number, now: Date, policy: conversations.AutoReturnPolicy): Promise<boolean> {
  return withTransaction(async (tx) => {
    const previousReason = await conversations.returnToAiIfQuiet(id, now, policy, tx);
    if (previousReason === null) return false; // owner wrote meanwhile, or no longer eligible
    const replyQueued = await queueUnanswered(id, now, tx);
    await logEvent(
      'mode_change',
      id,
      { from: 'human', to: 'ai', reason: 'auto_return', previousReason, quietMinutes: policy.quietMinutes, replyQueued },
      tx,
    );
    return true;
  });
}

const debounceWindow = () => ({
  quietSeconds: rules.debounce.quiet_seconds,
  maxWaitSeconds: rules.debounce.max_wait_seconds,
});

/** Queues the normal debounced reply for a customer message nobody answered yet. True if queued. */
export async function queueUnanswered(id: number, now: Date, tx: Db): Promise<boolean> {
  const wamid = await messages.lastUnansweredCustomerWamid(id, tx);
  if (!wamid) return false;
  await replyJobs.schedule(id, wamid, now, debounceWindow(), tx);
  return true;
}

export type CommandSwitch =
  | { switched: true; previousReason: string | null; replyQueued: boolean }
  | { switched: false };

/**
 * "ai <number>": gives the chat back to the AI. Run inside the admin command's transaction, so
 * the switch, the queued reply for an unanswered customer message and the audit row commit together.
 */
export async function returnToAiByCommand(id: number, tx: Db, now: Date = new Date()): Promise<CommandSwitch> {
  const current = await conversations.findById(id, tx);
  if (!current || current.mode === 'ai') return { switched: false };
  const previous = await conversations.forceMode(id, 'ai', conversations.OWNER_COMMAND_REASON, tx);
  if (!previous || previous.mode === 'ai') return { switched: false };
  const replyQueued = await queueUnanswered(id, now, tx);
  await logEvent(
    'mode_change',
    id,
    { from: 'human', to: 'ai', reason: conversations.OWNER_COMMAND_REASON, previousReason: previous.reason, replyQueued },
    tx,
  );
  return { switched: true, previousReason: previous.reason, replyQueued };
}

/**
 * "take <number>": pins the chat to the owner (reason owner_command, never auto-returned) and
 * cancels the AI reply waiting in the debounce window, in the same transaction. A reply already
 * being generated is dropped by the before-send mode check.
 */
export async function takeByCommand(id: number, tx: Db): Promise<{ previousMode: conversations.Mode } | null> {
  const previous = await conversations.forceMode(id, 'human', conversations.OWNER_COMMAND_REASON, tx);
  if (!previous) return null;
  const pending = await replyJobs.find(id, tx, true);
  if (pending) {
    await replyJobs.remove(id, tx);
    await logEvent('reply_cancelled', id, { reason: conversations.OWNER_COMMAND_REASON, generation: pending.generation }, tx);
  }
  await logEvent(
    'mode_change',
    id,
    { from: previous.mode, to: 'human', reason: conversations.OWNER_COMMAND_REASON, previousReason: previous.reason },
    tx,
  );
  return { previousMode: previous.mode };
}

/**
 * Gives quiet owner chats back to the AI (mode.auto_return_minutes; 0 = off).
 * Returns how many chats were switched. Called periodically by the reply worker.
 */
export async function runAutoReturn(now: Date = new Date()): Promise<number> {
  const minutes = rules.mode.auto_return_minutes;
  if (minutes <= 0) return 0;
  const policy = { quietMinutes: minutes, includeUnansweredHandoffs: rules.mode.auto_return_unanswered_handoffs };
  let switched = 0;
  for (const id of await conversations.findAutoReturnDue(now, policy)) {
    try {
      if (await returnOne(id, now, policy)) switched++;
    } catch (err) {
      logger.error({ err, conversationId: id }, 'auto-return failed for chat (stays with owner, retried next sweep)');
    }
  }
  return switched;
}
