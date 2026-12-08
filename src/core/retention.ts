/** Deletes old message text (rules.yaml limits.retention_days) at startup and then every few hours. */
import { rules } from '../config/rules.js';
import { deleteOldText } from '../db/repos/retention.js';
import { logger } from '../logger.js';

const EVERY_MS = 6 * 3_600_000;

async function run(): Promise<void> {
  try {
    const deleted = await deleteOldText(rules.limits.retention_days);
    logger.info({ deleted, days: rules.limits.retention_days }, 'old message text deleted');
  } catch (err) {
    logger.error({ err }, 'deleting old message text failed (tried again later)');
  }
}

/** Returns a stop function (used on shutdown). */
export function startRetention(): () => void {
  void run();
  const timer = setInterval(() => void run(), EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
