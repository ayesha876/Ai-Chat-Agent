import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/pool.js';
import { type EventKind, logEvent } from '../../src/db/repos/eventLog.js';
import { logger } from '../../src/logger.js';

const order = { name: 'Sana Tariq', phone: '923001234567', address: 'House 5, Model Town', quantity: 2 };

async function log(kind: EventKind, data: object): Promise<{ server: unknown; database: unknown }> {
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await logEvent(kind, 7, data, { query } as unknown as Db);
  return { server: info.mock.calls[0]?.[0], database: JSON.parse(query.mock.calls[0]?.[1][2]) };
}

describe('logEvent', () => {
  afterEach(() => void vi.restoreAllMocks());

  it.each<[EventKind, object]>([
    ['order_complete', { order }],
    ['business_switched', { droppedDraft: order }],
    ['number_ignored', { number: '923001234567' }],
    ['group_message_ignored', { from: '923001234567' }],
    ['admin_command', { text: 'ignore 923001234567', command: { kind: 'ignore', number: '923001234567' } }],
    ['handoff_alert_failed', { alert: { phone: '923001234567', name: 'Sana Tariq' } }],
    ['owner_alert_failed', { text: 'Sana Tariq (923001234567) ...' }],
    ['account_update', { raw: { phone_number: '923001234567' } }],
    ['ai_handoff', { reason: 'Sana Tariq wants a refund', aiReply: 'Ji Sana' }],
    ['reply_failed', { error: 'not JSON: Unexpected token, "Sana Tariq"... is not valid JSON for +92 300 1234567' }],
    ['some_future_event' as EventKind, { customerSaid: 'Sana Tariq 923001234567' }],
  ])('%s: customer data goes to the database, not to the server log', async (kind, data) => {
    const { server, database } = await log(kind, data);
    expect(database).toEqual(data);
    expect(JSON.stringify(server)).not.toMatch(/sana|tariq|1234567|model town|refund/i);
  });

  it('the server log keeps codes, numbers and error messages, and names what it left out', async () => {
    const { server } = await log('mode_change', {
      from: 'ai',
      to: 'human',
      reason: 'rule:printing_ai_off',
      replyQueued: true,
      attempts: 3,
      codes: [131047],
      error: 'Graph API HTTP 500',
      detail: 'free text',
    });
    expect(server).toEqual({
      kind: 'mode_change',
      conversationId: 7,
      from: 'ai',
      to: 'human',
      reason: 'rule:printing_ai_off',
      replyQueued: true,
      attempts: 3,
      codes: [131047],
      error: 'Graph API HTTP 500',
      onlyInDatabase: ['detail'],
    });
  });
});
