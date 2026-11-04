/**
 * Minimal forward-only SQL migration runner. Applies numbered .sql files from
 * src/db/migrations into a schema, each in its own transaction, exactly once.
 * An advisory lock stops two instances from migrating at the same time.
 * Run with: npm run migrate
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { pool } from './pool.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const LOCK_KEY = 726_001; // arbitrary constant shared by all instances of this app

export async function runMigrations(schema: string = env.DB_SCHEMA): Promise<string[]> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`invalid schema name: ${schema}`);

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS "${schema}".schema_migrations (
         name TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set(
      (await client.query<{ name: string }>(`SELECT name FROM "${schema}".schema_migrations`)).rows.map((r) => r.name),
    );

    const applied: string[] = [];
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL search_path TO "${schema}"`);
        await client.query(sql);
        await client.query(`INSERT INTO "${schema}".schema_migrations (name) VALUES ($1)`, [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
      logger.info({ file, schema }, 'migration applied');
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

// Allow running directly from the command line.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runMigrations()
    .then((applied) => {
      logger.info({ applied, schema: env.DB_SCHEMA }, applied.length ? 'migrations complete' : 'database already up to date');
    })
    .catch((err: Error) => {
      logger.error({ err }, 'migration failed');
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
