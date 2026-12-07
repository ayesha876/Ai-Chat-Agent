/**
 * Parses an owner admin message into a command (pure, unit-tested). The command list is
 * fixed by the owner (README "Owner admin commands"): do not add commands without asking.
 *   ai <number> | take <number> | status <number> | waiting | orders today | pause | resume | help
 *   cost (Phase 7, approved by the owner 2026-11-09)
 *   ignore <number> | unignore <number> (Phase 5B, approved plan 2026-12-04)
 *   switch <number> wood|printing (printing plan A1)
 * Case insensitive; extra spaces are ignored; numbers in any format (0300..., 92300..., +92 300-...).
 */
import { BUSINESS_IDS, type BusinessId, toBusinessId } from '../business/ids.js';
import { normalizePhone } from './orderExtraction.js';

export type NumberCommand = 'ai' | 'take' | 'status' | 'ignore' | 'unignore';
export type PlainCommand = 'waiting' | 'orders_today' | 'pause' | 'resume' | 'cost' | 'help';

export type AdminCommand =
  | { kind: NumberCommand; number: string }
  | { kind: PlainCommand }
  | { kind: 'switch'; number: string; business: BusinessId }
  /** "switch" without a known business name at the end. */
  | { kind: 'bad_business' }
  /** A number command whose number is missing or unreadable. */
  | { kind: 'bad_number'; command: NumberCommand | 'switch' }
  | { kind: 'unknown' };

const NUMBER_COMMANDS: readonly NumberCommand[] = ['ai', 'take', 'status', 'ignore', 'unignore'];
const PLAIN_COMMANDS: Readonly<Record<string, PlainCommand>> = {
  waiting: 'waiting',
  'orders today': 'orders_today',
  pause: 'pause',
  resume: 'resume',
  cost: 'cost',
  help: 'help',
};

/** International numbers (non-Pakistani) must already include the country code. */
const INTERNATIONAL_RE = /^[1-9]\d{9,14}$/;
/** Only digits and the usual separators may appear in a number argument. */
const NUMBER_ARG_RE = /^\+?[\d\s\-().]+$/;

/**
 * Phone number argument -> digits with country code (as stored in conversations.wa_id).
 * Pakistani mobiles in any local/international form -> 923XXXXXXXXX. Undefined if unreadable.
 */
export function parseNumberArg(raw: string): string | undefined {
  const arg = raw.trim();
  if (!NUMBER_ARG_RE.test(arg)) return undefined;
  const digits = arg.replace(/\D/g, '');
  const pk = normalizePhone(digits);
  if (pk) return pk;
  const intl = digits.startsWith('00') ? digits.slice(2) : digits;
  return INTERNATIONAL_RE.test(intl) ? intl : undefined;
}

export function parseAdminCommand(text: string): AdminCommand {
  const normalized = text.trim().replace(/\s+/g, ' ').toLowerCase();
  const plain = PLAIN_COMMANDS[normalized];
  if (plain) return { kind: plain };

  const [word = '', ...rest] = normalized.split(' ');
  if (word === 'switch') {
    const business = toBusinessId(rest.at(-1));
    if (!business) return { kind: 'bad_business' };
    const target = parseNumberArg(rest.slice(0, -1).join(' '));
    return target ? { kind: 'switch', number: target, business } : { kind: 'bad_number', command: 'switch' };
  }
  const command = NUMBER_COMMANDS.find((c) => c === word);
  if (!command) return { kind: 'unknown' };
  const number = parseNumberArg(rest.join(' '));
  return number ? { kind: command, number } : { kind: 'bad_number', command };
}

/** The command list sent for "help" (exactly the approved commands). */
export const HELP_TEXT = [
  'Commands:',
  'ai <number> - chat AI ko wapis',
  'take <number> - chat aap ke paas',
  'status <number> - mode, order, last 3 messages',
  'waiting - aap ke paas wale chats',
  'orders today - aaj ke orders',
  'pause - AI sab chats mein band',
  'resume - AI dobara on',
  'cost - aaj aur is mahine ka message kharcha',
  'ignore <number> - is number ko AI kabhi jawab nahi dega',
  'unignore <number> - ignore khatam',
  `switch <number> ${BUSINESS_IDS.join('|')} - chat doosre business mein`,
  'help - yeh list',
].join('\n');

export const UNKNOWN_REPLY = 'Command samajh nahi aayi. help likhein.';
