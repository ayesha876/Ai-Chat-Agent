import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/pool.js';
import { logEvent } from '../../src/db/repos/eventLog.js';
import { logger } from '../../src/logger.js';

const order = { name: 'Sana Tariq', phone: '923001234567', address: 'House 5, Model Town', quantity: 2 };

describe('logEvent', () => {
  afterEach(() => void vi.restoreAllMocks());

  it.each([
    ['order_complete', 'order'],
    ['order_draft_updated', 'order'],
    ['business_switched', 'droppedDraft'],
  ] as const)('%s: customer details go to the database, only field names to the server log', async (kind, key) => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const query = vi.fn().mockResolvedValue({ rows: [] });

    await logEvent(kind, 7, { by: 'keyword', [key]: order }, { query } as unknown as Db);

    expect(info.mock.calls[0]?.[0]).toEqual({
      kind,
      conversationId: 7,
      by: 'keyword',
      [key]: ['name', 'phone', 'address', 'quantity'],
    });
    expect(JSON.parse(query.mock.calls[0]?.[1][2])).toEqual({ by: 'keyword', [key]: order });
  });
});
