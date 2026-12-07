/** Admin commands received from OWNER_ADMIN_NUMBER. The wamid primary key deduplicates Meta retries. */
import { type Db, pool } from '../pool.js';

/** Records the command. Returns false if this wamid was already handled (retry). */
export async function insertIfNew(wamid: string, text: string, command: string, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query(
    'INSERT INTO admin_commands (wamid, text, command) VALUES ($1, $2, $3) ON CONFLICT (wamid) DO NOTHING',
    [wamid, text, command],
  );
  return rowCount === 1;
}

export async function setReply(wamid: string, reply: string, db: Db = pool): Promise<void> {
  await db.query('UPDATE admin_commands SET reply = $2 WHERE wamid = $1', [wamid, reply]);
}

/** When the owner last sent an admin command: opens their 24h window for plain-text alerts. */
export async function lastReceivedAt(db: Db = pool): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date | null }>('SELECT max(created_at) AS at FROM admin_commands');
  return rows[0]?.at ?? null;
}
