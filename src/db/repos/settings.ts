/** Global bot switches (one row in bot_settings). */
import { type Db, pool } from '../pool.js';

/** True while the owner has paused the AI for every chat ("pause" command). */
export async function isAiPaused(db: Db = pool): Promise<boolean> {
  const { rows } = await db.query<{ ai_paused: boolean }>('SELECT ai_paused FROM bot_settings WHERE id');
  return rows[0]?.ai_paused ?? false;
}

/** Sets the pause flag and returns the previous value. */
export async function setAiPaused(paused: boolean, db: Db = pool): Promise<boolean> {
  const { rows } = await db.query<{ was_paused: boolean }>(
    `WITH old AS (SELECT ai_paused AS was_paused FROM bot_settings WHERE id FOR UPDATE)
     UPDATE bot_settings
        SET ai_paused = $1,
            paused_at = CASE WHEN $1 THEN COALESCE(CASE WHEN old.was_paused THEN paused_at END, now()) ELSE NULL END,
            updated_at = now()
       FROM old
      WHERE id
     RETURNING old.was_paused`,
    [paused],
  );
  return rows[0]?.was_paused ?? false;
}
