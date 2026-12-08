import { beforeEach, expect, it, vi } from 'vitest';
import type { Adapters } from '../../src/adapters/index.js';
import { notifyRateLimited } from '../../src/core/ownerNotices.js';
import type { Conversation } from '../../src/db/repos/conversations.js';

const sent = new Set<string>();
vi.mock('../../src/db/repos/eventLog.js', () => ({
  hasRecentEvent: async (kind: string, id: number | null) => [...sent].some((key) => key.startsWith(`${kind}:${id ?? ''}`)),
  logEventSafe: async (kind: string, id: number) => void sent.add(`${kind}:${id}`),
}));
const chat = (id: number) => ({ id, waId: `92300000000${id}`, customerName: null }) as Conversation;
const sendText = vi.fn();
const adapters = { alerts: { sendText } } as unknown as Adapters;

beforeEach(() => {
  sent.clear();
  sendText.mockReset().mockImplementation(() => new Promise((r) => setTimeout(r, 5)));
});

it('messages that arrive at the same time give one notice per chat', async () => {
  await Promise.all([1, 1, 1, 2].map((id) => notifyRateLimited(adapters, chat(id), 'sender')));
  expect(sendText).toHaveBeenCalledTimes(2);
});

it('the total limit gives one notice for all chats together', async () => {
  await Promise.all([1, 2, 3].map((id) => notifyRateLimited(adapters, chat(id), 'total')));
  expect(sendText).toHaveBeenCalledTimes(1);
});

it('after a failed notice the next message tries again', async () => {
  sendText.mockRejectedValueOnce(new Error('down'));
  await notifyRateLimited(adapters, chat(1), 'sender');
  await notifyRateLimited(adapters, chat(1), 'sender');
  await notifyRateLimited(adapters, chat(1), 'sender');
  expect(sendText).toHaveBeenCalledTimes(2);
});
