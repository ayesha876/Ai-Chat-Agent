/**
 * Owner admin commands (Phase 5). Messages from OWNER_ADMIN_NUMBER never reach the AI or a
 * customer: each one is parsed (core/adminCommands.ts), run, and answered with ONE short
 * message back to the owner.
 *
 * Idempotency: the command is recorded by wamid in admin_commands in the same transaction as
 * its effect, so a Meta retry never runs it twice. The confirmation is sent after commit; if
 * that send fails the command still stands and the failure is logged.
 */
import type { Adapters } from '../adapters/index.js';
import { BUSINESS_IDS, type BusinessId } from '../business/ids.js';
import { requiredFields } from '../business/registry.js';
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import { type Db, withTransaction } from '../db/pool.js';
import * as adminCommands from '../db/repos/adminCommands.js';
import * as audience from '../db/repos/audience.js';
import * as conversations from '../db/repos/conversations.js';
import type { Conversation } from '../db/repos/conversations.js';
import { logEvent, logEventSafe } from '../db/repos/eventLog.js';
import * as messages from '../db/repos/messages.js';
import type { HistoryMessage } from '../db/repos/messages.js';
import * as ordersRepo from '../db/repos/orders.js';
import * as replyJobs from '../db/repos/replyJobs.js';
import * as settings from '../db/repos/settings.js';
import type { CustomerMessageEvent } from '../webhook/types.js';
import { type AdminCommand, HELP_TEXT, type NumberCommand, UNKNOWN_REPLY, parseAdminCommand } from './adminCommands.js';
import { assignBusiness } from './businessRouter.js';
import { buildCostReport } from './costTracking.js';
import { queueUnanswered, returnToAiByCommand, takeByCommand } from './mode.js';
import { type OrderDraft, missingFields, withPhoneFallback } from './orderExtraction.js';
import { isServiceWindowOpen } from './windows.js';

const STATUS_MESSAGES = 3;
const WAITING_LIST_LIMIT = 15;
const SNIPPET_CHARS = 60;
const MINUTE_MS = 60_000;

const SENDER_LABEL: Record<HistoryMessage['sender'], string> = { customer: 'Customer', ai: 'AI', owner: 'Aap' };

const label = (c: Pick<Conversation, 'waId' | 'customerName'>) => (c.customerName ? `${c.customerName} (${c.waId})` : c.waId);

/** "45m", "2h 5m", "3d 4h". */
export function ago(from: Date | null, now: Date): string {
  if (!from) return '?';
  const mins = Math.max(0, Math.floor((now.getTime() - from.getTime()) / MINUTE_MS));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const snippet = (m: HistoryMessage) => {
  const text = (m.body ?? '').replace(/\s+/g, ' ').trim() || `[${m.type}]`;
  return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 3)}...` : text;
};

const localTime = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: rules.admin.timezone,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);

const modeText = (c: Conversation) => (c.mode === 'ai' ? 'AI' : `Owner (${c.modeReason ?? 'unknown'})`);

async function orderText(c: Conversation, db: Db): Promise<string> {
  const draft = (await conversations.getOrderDraft(c.id, rules.order.draft_expiry_hours, db)) as OrderDraft | null;
  if (draft) {
    // Phone falls back to the WhatsApp number on completion, so it is never really missing.
    const missing = missingFields(withPhoneFallback(draft, c.waId), requiredFields(c.businessId));
    return missing.length ? `ban raha hai (missing: ${missing.join(', ')})` : 'ban raha hai (sab details aa gayi)';
  }
  const done = await ordersRepo.lastCompletedAt(c.id, db);
  return done ? `complete ${localTime(done)}` : 'koi nahi';
}

/** "24h window: khula (10 Nov, 14:05 tak)" plus the free ad window while it lasts (Phase 7). */
export function windowText(c: Pick<Conversation, 'serviceWindowExpiresAt' | 'freeWindowExpiresAt'>, now: Date): string {
  const open = isServiceWindowOpen(c.serviceWindowExpiresAt, now, rules.windows.safety_minutes);
  const service =
    open && c.serviceWindowExpiresAt ? `khula (${localTime(c.serviceWindowExpiresAt)} tak)` : 'band (AI reply nahi kar sakta)';
  const freeAd =
    c.freeWindowExpiresAt && c.freeWindowExpiresAt.getTime() > now.getTime()
      ? ` | Free ad window: ${localTime(c.freeWindowExpiresAt)} tak`
      : '';
  return `24h window: ${service}${freeAd}`;
}

async function status(c: Conversation, db: Db, now: Date): Promise<string> {
  const recent = await messages.recentForConversation(c.id, STATUS_MESSAGES, db);
  const lines = [`${label(c)}: ${modeText(c)}`, `Order: ${await orderText(c, db)}`, windowText(c, now)];
  lines.push(recent.length ? `Last ${recent.length}:` : 'Koi message nahi.');
  for (const m of recent) lines.push(`${SENDER_LABEL[m.sender]}: ${snippet(m)}`);
  return lines.join('\n');
}

async function returnToAi(c: Conversation, db: Db): Promise<string> {
  // The owner decided this number is a customer (overrides "personal"/"saved contact", Phase 5B).
  await audience.markCustomer(c.waId, 'owner', null, db);
  const result = await returnToAiByCommand(c.id, db);
  if (!result.switched) return `${label(c)} pehle se AI ke paas hai.`;
  const pending = result.replyQueued ? ' Pending message ka jawab AI dega.' : '';
  const paused = (await settings.isAiPaused(db)) ? ' (AI abhi pause hai: resume likhein.)' : '';
  return `${label(c)} ab AI ke paas.${pending}${paused}`;
}

async function take(c: Conversation, db: Db): Promise<string> {
  await takeByCommand(c.id, db);
  return `${label(c)} ab aap ke paas. AI chup rahega (wapis: ai ${c.waId}).`;
}

/** ignore / unignore: stored in the database, so it survives restarts and deploys (Phase 5B). */
async function setIgnore(number: string, ignore: boolean, db: Db): Promise<string> {
  const was = await audience.setIgnored(number, ignore, db);
  const c = await conversations.findByWaId(number, db);
  if (ignore && c && (await replyJobs.find(c.id, db, true))) {
    await replyJobs.remove(c.id, db); // a reply waiting in the debounce window is not sent
  }
  await logEvent(ignore ? 'number_ignored' : 'number_unignored', c?.id ?? null, { number, was }, db);
  if (ignore) return was ? `${number} pehle se ignore hai.` : `${number} ignore: AI is number ko jawab nahi dega (wapis: unignore ${number}).`;
  return was ? `${number} unignore: AI dobara jawab dega.` : `${number} ignore list mein nahi tha.`;
}

async function onNumber(kind: NumberCommand, number: string, db: Db, now: Date): Promise<string> {
  if (kind === 'ignore' || kind === 'unignore') return setIgnore(number, kind === 'ignore', db);
  const c = await conversations.findByWaId(number, db);
  if (!c) return `${number} ka koi chat nahi mila.`;
  if (kind === 'ai') return returnToAi(c, db);
  if (kind === 'take') return take(c, db);
  return status(c, db, now);
}

/** "switch": moves the chat to the other business; an unanswered message is then answered by that one. */
async function switchBusiness(number: string, to: BusinessId, db: Db, now: Date): Promise<string> {
  const c = await conversations.findByWaId(number, db);
  if (!c) return `${number} ka koi chat nahi mila.`;
  if (c.businessId === to) return `${label(c)} pehle se ${to} mein hai.`;
  const moved = await assignBusiness(c, to, 'owner', db);
  if (moved.businessId !== to) return `${label(c)} abhi switch nahi hua. Dobara bhejein.`;
  // Re-queued, so a reply already being written for the old business is replaced, not sent.
  if (moved.mode === 'ai') await queueUnanswered(c.id, now, db);
  const withOwner = moved.mode === 'human' ? ` Chat abhi aap ke paas hai (AI ko dena ho: ai ${c.waId}).` : '';
  return `${label(c)} ab ${to} mein.${withOwner}`;
}

async function waiting(db: Db, now: Date): Promise<string> {
  const { total, chats } = await conversations.listOwnerChats(WAITING_LIST_LIMIT, db);
  if (total === 0) return 'Koi chat aap ke paas nahi. Sab AI ke paas hain.';
  const lines = [`Aap ke paas ${total} chat${total === 1 ? '' : 's'} (purane pehle):`];
  chats.forEach((c, i) => lines.push(`${i + 1}. ${label(c)} - ${c.modeReason ?? 'unknown'} - ${ago(c.modeChangedAt, now)}`));
  if (total > chats.length) lines.push(`+${total - chats.length} aur`);
  return lines.join('\n');
}

async function ordersToday(db: Db, now: Date): Promise<string> {
  const perBusiness = await ordersRepo.completedToday(now, rules.admin.timezone, db);
  if (perBusiness.length === 0) return 'Aaj abhi tak koi order nahi.';
  const count = (o: { orders: number; pieces: number }) =>
    `${o.orders} order${o.orders === 1 ? '' : 's'}, total ${o.pieces} piece${o.pieces === 1 ? '' : 's'}`;
  const all = perBusiness.reduce((sum, o) => ({ orders: sum.orders + o.orders, pieces: sum.pieces + o.pieces }), { orders: 0, pieces: 0 });
  const split = perBusiness.length > 1 ? perBusiness.map((o) => `\n${o.businessId ?? '?'}: ${count(o)}`).join('') : '';
  return `Aaj ${count(all)}.${split}`;
}

async function setPaused(paused: boolean, db: Db): Promise<string> {
  const was = await settings.setAiPaused(paused, db);
  if (was === paused) return paused ? 'AI pehle se band hai.' : 'AI pehle se on hai.';
  await logEvent(paused ? 'ai_paused' : 'ai_resumed', null, { by: 'owner_command' }, db);
  return paused
    ? 'AI sab chats mein band. Aap sab handle karein (wapis: resume).'
    : 'AI dobara on. Rukay hue jawab ab jayenge.';
}

/** Runs one command inside the caller's transaction and returns the reply for the owner. */
export async function executeCommand(cmd: AdminCommand, db: Db, now: Date = new Date()): Promise<string> {
  switch (cmd.kind) {
    case 'ai':
    case 'take':
    case 'status':
    case 'ignore':
    case 'unignore':
      return onNumber(cmd.kind, cmd.number, db, now);
    case 'switch':
      return switchBusiness(cmd.number, cmd.business, db, now);
    case 'bad_business':
      return `Business samajh nahi aaya. Misal: switch 03001234567 ${BUSINESS_IDS.join(' ya ')}`;
    case 'bad_number':
      return `Number samajh nahi aaya. Misal: ${cmd.command} 03001234567${cmd.command === 'switch' ? ' printing' : ''}`;
    case 'waiting':
      return waiting(db, now);
    case 'orders_today':
      return ordersToday(db, now);
    case 'pause':
      return setPaused(true, db);
    case 'resume':
      return setPaused(false, db);
    case 'cost':
      return buildCostReport(now, db);
    case 'help':
      return HELP_TEXT;
    case 'unknown':
      return UNKNOWN_REPLY;
  }
}

/** Entry point for every message from OWNER_ADMIN_NUMBER (core/inbound.ts). */
export async function handleAdminMessage(adapters: Adapters, e: CustomerMessageEvent): Promise<void> {
  const text = e.type === 'text' ? e.text?.trim() : undefined;
  if (!text) {
    // A photo, reaction or voice note is not a command: log it, send nothing.
    await logEvent('admin_message', null, { wamid: e.wamid, type: e.type, note: 'not a text command: ignored' });
    return;
  }
  const cmd = parseAdminCommand(text);
  const reply = await withTransaction(async (tx) => {
    if (!(await adminCommands.insertIfNew(e.wamid, text, cmd.kind, tx))) return null;
    const r = await executeCommand(cmd, tx);
    await adminCommands.setReply(e.wamid, r, tx);
    await logEvent('admin_command', null, { wamid: e.wamid, text, command: cmd }, tx);
    return r;
  });
  if (reply === null) {
    await logEvent('admin_command_duplicate', null, { wamid: e.wamid });
    return;
  }
  try {
    await adapters.messaging.sendText(env.OWNER_ADMIN_NUMBER, reply);
  } catch (err) {
    await logEventSafe('admin_reply_failed', null, { wamid: e.wamid, command: cmd.kind, error: (err as Error).message });
  }
}
