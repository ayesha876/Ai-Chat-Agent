/**
 * Debounced reply jobs: at most one row per conversation.
 * Times are passed in explicitly (not now()) so debounce timing is deterministic in tests.
 *
 * Ownership: claimDue() stamps claimed_at; that timestamp is the claim token. isCurrent()
 * and complete() require it, so a worker whose lease expired (and whose job was re-claimed
 * by another run) can never send or delete — no duplicate reply.
 */
import { type Db, pool } from '../pool.js';

export interface ReplyJob {
  conversationId: number;
  firstMessageAt: Date;
  dueAt: Date;
  lastWamid: string;
  generation: number;
  claimedAt: Date | null;
  claimedGeneration: number | null;
  attempts: number;
}

interface Row {
  conversation_id: string;
  first_message_at: Date;
  due_at: Date;
  last_wamid: string;
  generation: number;
  claimed_at: Date | null;
  claimed_generation: number | null;
  attempts: number;
}

const toJob = (r: Row): ReplyJob => ({
  conversationId: Number(r.conversation_id),
  firstMessageAt: r.first_message_at,
  dueAt: r.due_at,
  lastWamid: r.last_wamid,
  generation: r.generation,
  claimedAt: r.claimed_at,
  claimedGeneration: r.claimed_generation,
  attempts: r.attempts,
});

export interface DebounceWindow {
  quietSeconds: number;
  maxWaitSeconds: number;
}

const plusSeconds = (d: Date, s: number) => new Date(d.getTime() + s * 1000);
const later = (a: Date, b: Date) => (a > b ? a : b);
const earlier = (a: Date, b: Date) => (a < b ? a : b);

/**
 * Debounce rule for a new customer message at `at` (pure, unit-tested):
 *  - first message, or the first message after a worker started generating -> new burst:
 *    due = at + quiet.
 *  - otherwise same burst: due = min(at + quiet, burst start + max wait), and never earlier
 *    than the current due time (keeps a retry backoff; a late/out-of-order message cannot
 *    pull the reply forward).
 */
export function nextWindow(
  existing: Pick<ReplyJob, 'firstMessageAt' | 'dueAt' | 'claimedAt' | 'generation' | 'claimedGeneration'> | null,
  at: Date,
  w: DebounceWindow,
): { firstMessageAt: Date; dueAt: Date } {
  const newBurst =
    !existing || (existing.claimedAt !== null && existing.generation === existing.claimedGeneration);
  if (newBurst) return { firstMessageAt: at, dueAt: plusSeconds(at, w.quietSeconds) };
  const due = earlier(plusSeconds(at, w.quietSeconds), plusSeconds(existing.firstMessageAt, w.maxWaitSeconds));
  return { firstMessageAt: existing.firstMessageAt, dueAt: later(due, existing.dueAt) };
}

/**
 * Called for every new customer message, inside the transaction that stores it (which
 * already holds the conversation row lock, so messages of one chat are serialized here).
 */
export async function schedule(
  conversationId: number,
  wamid: string,
  at: Date,
  w: DebounceWindow,
  db: Db = pool,
): Promise<ReplyJob> {
  const existing = await find(conversationId, db, true);
  const win = nextWindow(existing, at, w);
  if (!existing) {
    const { rows } = await db.query<Row>(
      `INSERT INTO reply_jobs (conversation_id, first_message_at, due_at, last_wamid)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [conversationId, win.firstMessageAt, win.dueAt, wamid],
    );
    return toJob(rows[0] as Row);
  }
  const { rows } = await db.query<Row>(
    `UPDATE reply_jobs
        SET first_message_at = $2, due_at = $3, last_wamid = $4,
            generation = generation + 1, updated_at = now()
      WHERE conversation_id = $1
      RETURNING *`,
    [conversationId, win.firstMessageAt, win.dueAt, wamid],
  );
  return toJob(rows[0] as Row);
}

/**
 * Claims up to `limit` due jobs. A claimed job whose worker died (claim older than
 * `leaseSeconds`) is claimed again, so a crash never loses a reply.
 */
export async function claimDue(now: Date, leaseSeconds: number, limit: number, db: Db = pool): Promise<ReplyJob[]> {
  const { rows } = await db.query<Row>(
    `UPDATE reply_jobs j
        SET claimed_at = $1, claimed_generation = j.generation, updated_at = now()
       FROM (SELECT conversation_id FROM reply_jobs
              WHERE due_at <= $1
                AND (claimed_at IS NULL OR claimed_at < $1::timestamptz - make_interval(secs => $2))
              ORDER BY due_at
              LIMIT $3
              FOR UPDATE SKIP LOCKED) due
      WHERE j.conversation_id = due.conversation_id
      RETURNING j.*`,
    [now, leaseSeconds, limit],
  );
  return rows.map(toJob);
}

/** Single-instance startup: no live worker can own a claim yet, so free them all at once. */
export async function releaseAllClaims(db: Db = pool): Promise<number> {
  const { rowCount } = await db.query(
    'UPDATE reply_jobs SET claimed_at = NULL, claimed_generation = NULL, updated_at = now() WHERE claimed_at IS NOT NULL',
  );
  return rowCount ?? 0;
}

/** True while this claim still owns the job and no newer customer message arrived. */
export async function isCurrent(
  conversationId: number,
  generation: number,
  claimToken: Date,
  db: Db = pool,
): Promise<boolean> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM reply_jobs WHERE conversation_id = $1 AND generation = $2 AND claimed_at = $3',
    [conversationId, generation, claimToken],
  );
  return rowCount === 1;
}

/**
 * Finishes a job (only if this claim still owns it). If a newer message arrived meanwhile,
 * the row is kept and unclaimed so the newer turn still gets its reply. True if deleted.
 */
export async function complete(
  conversationId: number,
  generation: number,
  claimToken: Date,
  db: Db = pool,
): Promise<boolean> {
  const { rowCount } = await db.query(
    'DELETE FROM reply_jobs WHERE conversation_id = $1 AND generation = $2 AND claimed_at = $3',
    [conversationId, generation, claimToken],
  );
  if (rowCount === 1) return true;
  await db.query(
    `UPDATE reply_jobs SET claimed_at = NULL, claimed_generation = NULL, updated_at = now()
      WHERE conversation_id = $1 AND claimed_at = $2`,
    [conversationId, claimToken],
  );
  return false;
}

/** Gives the job back unanswered (AI paused): unclaimed, no attempt counted, runs again later. */
export async function release(conversationId: number, claimToken: Date, db: Db = pool): Promise<void> {
  await db.query(
    `UPDATE reply_jobs SET claimed_at = NULL, claimed_generation = NULL, updated_at = now()
      WHERE conversation_id = $1 AND claimed_at = $2`,
    [conversationId, claimToken],
  );
}

/** After a processing error: retry later, counting the attempt. Returns the new attempt count. */
export async function retryLater(conversationId: number, dueAt: Date, db: Db = pool): Promise<number> {
  const { rows } = await db.query<{ attempts: number }>(
    `UPDATE reply_jobs
        SET claimed_at = NULL, claimed_generation = NULL, attempts = attempts + 1,
            due_at = GREATEST(due_at, $2::timestamptz), updated_at = now()
      WHERE conversation_id = $1
      RETURNING attempts`,
    [conversationId, dueAt],
  );
  return rows[0]?.attempts ?? 0;
}

export async function remove(conversationId: number, db: Db = pool): Promise<void> {
  await db.query('DELETE FROM reply_jobs WHERE conversation_id = $1', [conversationId]);
}

export async function find(conversationId: number, db: Db = pool, forUpdate = false): Promise<ReplyJob | null> {
  const { rows } = await db.query<Row>(
    `SELECT * FROM reply_jobs WHERE conversation_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [conversationId],
  );
  return rows[0] ? toJob(rows[0]) : null;
}
