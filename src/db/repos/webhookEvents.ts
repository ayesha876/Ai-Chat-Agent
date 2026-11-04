/**
 * Raw webhook log. Meta has no API to re-fetch past webhooks, so every signed
 * payload is kept. Unsigned requests are only written to the app log, never the
 * DB, so junk traffic cannot fill the table.
 */
import { pool } from '../pool.js';

export async function recordValid(fields: string[], raw: unknown): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO webhook_events (fields, signature_valid, raw) VALUES ($1, true, $2) RETURNING id',
    [fields, JSON.stringify(raw)],
  );
  return Number(rows[0]?.id);
}

export async function markProcessed(id: number, error?: string): Promise<void> {
  await pool.query('UPDATE webhook_events SET processed_at = now(), error = $2 WHERE id = $1', [id, error ?? null]);
}
