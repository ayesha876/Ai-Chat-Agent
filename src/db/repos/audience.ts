/** Phase 5B storage: saved contacts, one audience verdict per number, and the ignore list. */
import { type Db, pool } from '../pool.js';

export type AudienceKind = 'customer' | 'personal' | 'supplier' | 'courier';
export type DecidedBy = 'ad' | 'keyword' | 'classifier' | 'existing_chat' | 'fallback' | 'owner';

export interface AudienceVerdict {
  kind: AudienceKind;
  decidedBy: DecidedBy;
  detail: string | null;
}

// ---- saved contacts (owner's phone, via contact sync) ----

export async function upsertSavedContact(waId: string, name: string | null, db: Db = pool): Promise<void> {
  await db.query(
    `INSERT INTO saved_contacts (wa_id, name) VALUES ($1, $2)
     ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, saved_contacts.name), synced_at = now()`,
    [waId, name],
  );
}

export async function removeSavedContact(waId: string, db: Db = pool): Promise<void> {
  await db.query('DELETE FROM saved_contacts WHERE wa_id = $1', [waId]);
}

/**
 * Why this number may not be answered, in one round trip (checked twice per reply). A saved contact
 * that an ad or the owner made a customer does not count as a saved contact.
 */
export async function getBlocks(waId: string, db: Db = pool): Promise<{ ignored: boolean; savedContact: boolean }> {
  const { rows } = await db.query<{ ignored: boolean; saved_contact: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ignored_numbers WHERE wa_id = $1 AND ignored) AS ignored,
            EXISTS (SELECT 1 FROM saved_contacts WHERE wa_id = $1)
              AND NOT EXISTS (SELECT 1 FROM number_audience
                               WHERE wa_id = $1 AND kind = 'customer' AND decided_by IN ('ad', 'owner')) AS saved_contact`,
    [waId],
  );
  return { ignored: rows[0]?.ignored ?? false, savedContact: rows[0]?.saved_contact ?? false };
}

// ---- audience verdict (decided once per number) ----

export async function getVerdict(waId: string, db: Db = pool): Promise<AudienceVerdict | null> {
  const { rows } = await db.query<{ kind: AudienceKind; decided_by: DecidedBy; detail: string | null }>(
    'SELECT kind, decided_by, detail FROM number_audience WHERE wa_id = $1',
    [waId],
  );
  const r = rows[0];
  return r ? { kind: r.kind, decidedBy: r.decided_by, detail: r.detail } : null;
}

/** Stores the first verdict only; returns the verdict that is stored (an earlier one wins). */
export async function setVerdictIfNew(waId: string, v: AudienceVerdict, db: Db = pool): Promise<AudienceVerdict> {
  await db.query(
    `INSERT INTO number_audience (wa_id, kind, decided_by, detail) VALUES ($1, $2, $3, $4)
     ON CONFLICT (wa_id) DO NOTHING`,
    [waId, v.kind, v.decidedBy, v.detail],
  );
  return (await getVerdict(waId, db)) ?? v;
}

/**
 * Makes the number a customer even over an earlier verdict: an ad click ('ad'), or the owner
 * giving the chat to the AI with "ai <number>" ('owner').
 */
export async function markCustomer(waId: string, by: 'ad' | 'owner', detail: string | null, db: Db = pool): Promise<void> {
  await db.query(
    `INSERT INTO number_audience (wa_id, kind, decided_by, detail) VALUES ($1, 'customer', $2, $3)
     ON CONFLICT (wa_id) DO UPDATE SET kind = 'customer', decided_by = EXCLUDED.decided_by,
                                       detail = EXCLUDED.detail, decided_at = now()`,
    [waId, by, detail],
  );
}

// ---- ignore list ----

export async function isIgnored(waId: string, db: Db = pool): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM ignored_numbers WHERE wa_id = $1 AND ignored', [waId]);
  return rowCount === 1;
}

/** ignore / unignore command. Returns the previous state (false if the number was never listed). */
export async function setIgnored(waId: string, ignored: boolean, db: Db = pool): Promise<boolean> {
  const { rows } = await db.query<{ was: boolean | null }>(
    `WITH old AS (SELECT ignored AS was FROM ignored_numbers WHERE wa_id = $1)
     INSERT INTO ignored_numbers (wa_id, ignored, source) VALUES ($1, $2, 'command')
     ON CONFLICT (wa_id) DO UPDATE SET ignored = EXCLUDED.ignored, source = 'command', updated_at = now()
     RETURNING (SELECT was FROM old) AS was`,
    [waId, ignored],
  );
  return rows[0]?.was ?? false;
}

/** Startup seed from rules.yaml. Never overrides a row the owner changed with a command. */
export async function seedIgnored(waIds: readonly string[], db: Db = pool): Promise<number> {
  if (waIds.length === 0) return 0;
  const { rowCount } = await db.query(
    `INSERT INTO ignored_numbers (wa_id, ignored, source)
     SELECT unnest($1::text[]), true, 'seed'
     ON CONFLICT (wa_id) DO NOTHING`,
    [waIds],
  );
  return rowCount ?? 0;
}
