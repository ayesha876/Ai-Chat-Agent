import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAlertProvider } from '../../src/adapters/alerts/console.js';
import { logger, loggerOptions } from '../../src/logger.js';

const PRIVATE = /sana|1234567|model town/i;
const alert = { customerName: 'Sana', phone: '923001234567', source: 'organic', reason: 'Sana is angry', summary: 'Model Town bhej dein' } as const;

describe('server logs', () => {
  afterEach(() => void vi.restoreAllMocks());

  it('an error is logged with its code and place, without what the customer wrote or their number', () => {
    const lines: string[] = [];
    const log = pino({ ...loggerOptions, level: 'info' }, { write: (line: string) => void lines.push(line) });
    const err = Object.assign(new Error('duplicate "Sana" for +92 300 1234567'), {
      code: '23505',
      detail: 'Key (wa_id)=(923001234567) already exists.',
    });
    log.error({ err }, 'failed');
    expect(lines[0]).not.toMatch(PRIVATE);
    expect(lines[0]).toContain('23505');
    expect(lines[0]).toContain('privateLogs.test.ts');
  });

  it('console alerts in production show only the last 4 digits', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const alerts = new ConsoleAlertProvider(false);
    await alerts.sendHandoffAlert(alert);
    await alerts.sendText('Sana (923001234567) Model Town');
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toMatch(PRIVATE);
    expect(logged).toContain('4567');
  });

  it('console alerts while developing show the text', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    await new ConsoleAlertProvider(true).sendText('Sana needs help');
    expect(JSON.stringify(info.mock.calls)).toContain('Sana needs help');
  });
});
