/**
 * Reply worker: polls reply_jobs, and for each job whose debounce window has passed,
 * generates ONE reply covering every message of the customer's turn.
 *
 *  - Jobs live in the DB, so a crash or restart never loses a pending reply: a claim
 *    older than LEASE_SECONDS is picked up again.
 *  - If the customer writes again while the reply is being generated, that reply is
 *    dropped (superseded) and the job runs again for the whole, longer turn.
 *  - Unexpected errors retry with a delay; after MAX_ATTEMPTS the chat goes to the owner.
 */
import type { Adapters } from '../adapters/index.js';
import * as conversations from '../db/repos/conversations.js';
import { logEvent } from '../db/repos/eventLog.js';
import * as replyJobs from '../db/repos/replyJobs.js';
import type { ReplyJob } from '../db/repos/replyJobs.js';
import { logger } from '../logger.js';
import { runInBackground } from './background.js';
import { replyToCustomer } from './reply.js';

export const POLL_INTERVAL_MS = 1000;
/** Longer than the slowest possible reply (LLM retries + human-like pause). */
export const LEASE_SECONDS = 300;
export const MAX_ATTEMPTS = 3;
export const RETRY_DELAY_MS = 30_000;
const CLAIM_BATCH = 10;

/** Exported for tests. */
export async function onJobError(adapters: Adapters, job: ReplyJob, err: unknown): Promise<void> {
  const error = (err as Error).message;
  logger.error({ err, conversationId: job.conversationId }, 'reply job failed');
  const attempts = await replyJobs.retryLater(job.conversationId, new Date(Date.now() + RETRY_DELAY_MS));
  await logEvent('reply_job_failed', job.conversationId, { error, attempts });
  if (attempts < MAX_ATTEMPTS) return;

  // Give up: hand the chat to the owner rather than leave the customer without an answer.
  await replyJobs.remove(job.conversationId);
  if (await conversations.handOffIfAi(job.conversationId, 'ai_job_failed')) {
    await logEvent('mode_change', job.conversationId, { from: 'ai', to: 'human', reason: 'ai_job_failed', detail: error });
    const convo = await conversations.findById(job.conversationId);
    await adapters.alerts.sendText(
      `AI could not reply to ${convo?.customerName ?? convo?.waId ?? job.conversationId} (${convo?.waId ?? '?'}). Please reply yourself.`,
    );
  }
}

export async function processJob(adapters: Adapters, job: ReplyJob): Promise<void> {
  const generation = job.claimedGeneration ?? job.generation;
  const token = job.claimedAt;
  if (!token) throw new Error('processJob needs a claimed job (claimDue)');
  try {
    const outcome = await replyToCustomer(adapters, job.conversationId, job.lastWamid, {
      isCurrent: () => replyJobs.isCurrent(job.conversationId, generation, token),
    });
    // Superseded or not, complete() keeps the row if a newer message arrived, so it runs again.
    await replyJobs.complete(job.conversationId, generation, token);
    logger.debug({ conversationId: job.conversationId, generation, outcome }, 'reply job done');
  } catch (err) {
    await onJobError(adapters, job, err).catch((e: unknown) =>
      logger.error({ err: e, conversationId: job.conversationId }, 'reply job error handling failed'),
    );
  }
}

/**
 * Claims every job due at `now` and starts it in the background (jobs for different
 * chats run in parallel). Returns how many were started. Tests pass `now` explicitly.
 */
export async function processDueJobs(adapters: Adapters, now: Date = new Date()): Promise<number> {
  const jobs = await replyJobs.claimDue(now, LEASE_SECONDS, CLAIM_BATCH);
  for (const job of jobs) {
    runInBackground(`reply:${job.conversationId}`, () => processJob(adapters, job));
  }
  return jobs.length;
}

/**
 * Starts polling. Returns a stop function (used on shutdown).
 * Single server instance: claims left by a crashed/restarted process are freed first,
 * so pending replies resume immediately instead of after the lease.
 */
export function startReplyWorker(adapters: Adapters, intervalMs = POLL_INTERVAL_MS): () => void {
  replyJobs
    .releaseAllClaims()
    .then((n) => n > 0 && logger.info({ released: n }, 'resumed reply jobs from before restart'))
    .catch((err: unknown) => logger.error({ err }, 'could not release old reply-job claims'));
  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    processDueJobs(adapters)
      .catch((err: unknown) => logger.error({ err }, 'reply worker poll failed'))
      .finally(() => {
        polling = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
