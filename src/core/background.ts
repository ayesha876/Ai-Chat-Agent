/**
 * Tracks fire-and-forget work (e.g. sending a reply after the webhook already
 * returned 200) so errors are logged and tests/shutdown can wait for it.
 * Phase 3 replaces most of this with DB-backed jobs (debounce).
 */
import { logger } from '../logger.js';

const pending = new Set<Promise<void>>();

export function runInBackground(name: string, task: () => Promise<void>): void {
  const p: Promise<void> = task()
    .catch((err: unknown) => {
      logger.error({ err, task: name }, 'background task failed');
    })
    .finally(() => {
      pending.delete(p);
    });
  pending.add(p);
}

/** Resolves when all background work (including work started meanwhile) has finished. */
export async function drainBackground(): Promise<void> {
  while (pending.size > 0) {
    await Promise.all([...pending]);
  }
}
