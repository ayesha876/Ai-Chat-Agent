import { describe, expect, it } from 'vitest';
import { ago } from '../../src/core/admin.js';
import { HELP_TEXT, UNKNOWN_REPLY, parseAdminCommand, parseNumberArg } from '../../src/core/adminCommands.js';

describe('parseNumberArg: any Pakistani format -> 923XXXXXXXXX', () => {
  it.each([
    ['03001234567'],
    ['923001234567'],
    ['+923001234567'],
    ['+92 300 1234567'],
    ['0300-1234567'],
    ['00923001234567'],
    ['(0300) 123 4567'],
  ])('%s', (raw) => {
    expect(parseNumberArg(raw)).toBe('923001234567');
  });

  it('keeps foreign numbers that include the country code', () => {
    expect(parseNumberArg('+44 7911 123456')).toBe('447911123456');
    expect(parseNumberArg('00971501234567')).toBe('971501234567');
  });

  it.each([[''], ['abc'], ['0300123'], ['0300 12345a'], ['12345'], ['0300123456789012345']])('rejects %j', (raw) => {
    expect(parseNumberArg(raw)).toBeUndefined();
  });
});

describe('parseAdminCommand: the approved command list', () => {
  it.each([
    ['ai 03001234567', { kind: 'ai', number: '923001234567' }],
    ['take +92 300 1234567', { kind: 'take', number: '923001234567' }],
    ['status 923001234567', { kind: 'status', number: '923001234567' }],
    ['waiting', { kind: 'waiting' }],
    ['orders today', { kind: 'orders_today' }],
    ['pause', { kind: 'pause' }],
    ['resume', { kind: 'resume' }],
    ['help', { kind: 'help' }],
    ['cost', { kind: 'cost' }],
  ])('%j', (text, expected) => {
    expect(parseAdminCommand(text)).toEqual(expected);
  });

  it('is case insensitive and ignores extra spaces', () => {
    expect(parseAdminCommand('  AI   0300 1234567 ')).toEqual({ kind: 'ai', number: '923001234567' });
    expect(parseAdminCommand('Orders   TODAY')).toEqual({ kind: 'orders_today' });
    expect(parseAdminCommand('PAUSE\n')).toEqual({ kind: 'pause' });
    expect(parseAdminCommand('Help')).toEqual({ kind: 'help' });
    expect(parseAdminCommand(' COST ')).toEqual({ kind: 'cost' });
  });

  it('a number command with a missing or unreadable number', () => {
    expect(parseAdminCommand('ai')).toEqual({ kind: 'bad_number', command: 'ai' });
    expect(parseAdminCommand('take hina')).toEqual({ kind: 'bad_number', command: 'take' });
    expect(parseAdminCommand('status 0300')).toEqual({ kind: 'bad_number', command: 'status' });
  });

  it.each([
    ['hello'],
    ['orders'],
    ['orders yesterday'],
    ['pause now'],
    ['waiting list'],
    ['aistatus 03001234567'],
    ['stop'],
    ['help me'],
    ['cost today'],
    [''],
  ])('anything else is unknown: %j', (text) => {
    expect(parseAdminCommand(text)).toEqual({ kind: 'unknown' });
  });

  it('help lists exactly the 12 approved commands (cost: Phase 7, ignore/unignore: Phase 5B, switch: printing P1); unknown reply is the approved text', () => {
    const commands = HELP_TEXT.split('\n').slice(1).map((l) => l.split(' - ')[0]);
    expect(commands).toEqual([
      'ai <number>',
      'take <number>',
      'status <number>',
      'waiting',
      'orders today',
      'pause',
      'resume',
      'cost',
      'ignore <number>',
      'unignore <number>',
      'switch <number> wood|printing',
      'help',
    ]);
    expect(UNKNOWN_REPLY).toBe('Command samajh nahi aayi. help likhein.');
  });
});

describe('ago', () => {
  const now = new Date('2026-11-06T12:00:00Z');
  const before = (mins: number) => new Date(now.getTime() - mins * 60_000);
  it('formats minutes, hours and days', () => {
    expect(ago(before(0), now)).toBe('0m');
    expect(ago(before(45), now)).toBe('45m');
    expect(ago(before(125), now)).toBe('2h 5m');
    expect(ago(before(3 * 1440 + 4 * 60), now)).toBe('3d 4h');
    expect(ago(null, now)).toBe('?');
  });
});
