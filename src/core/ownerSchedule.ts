/** Owner messages that depend on the time: unfinished orders and the daily summary. Checked every minute. */
import type { Adapters } from '../adapters/index.js';
import { logger } from '../logger.js';
import { notifyAbandonedOrders } from './abandonedOrders.js';
import { sendDailySummary } from './dailySummary.js';

const EVERY_MS = 60_000;

async function run(adapters: Adapters): Promise<void> {
  await notifyAbandonedOrders(adapters).catch((err: unknown) => logger.error({ err }, 'unfinished order check failed'));
  await sendDailySummary(adapters).catch((err: unknown) => logger.error({ err }, 'daily summary check failed'));
}

/** Returns a stop function (used on shutdown). */
export function startOwnerSchedule(adapters: Adapters): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void run(adapters).finally(() => {
      running = false;
    });
  }, EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
