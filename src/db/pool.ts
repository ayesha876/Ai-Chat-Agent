/**
 * Postgres connection pool (Supabase session pooler in dev, any Postgres later).
 * Every connection is pinned to DB_SCHEMA so tests can use an isolated "test" schema.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../logger.js';

function sslConfig(): pg.PoolConfig['ssl'] {
  if (!env.DATABASE_SSL) return false;
  if (env.DATABASE_CA_CERT) {
    return { ca: readFileSync(env.DATABASE_CA_CERT, 'utf8'), rejectUnauthorized: true };
  }
  // Encrypted but NOT certificate-verified (open to MITM). Dev only:
  // download Supabase's CA cert and set DATABASE_CA_CERT before production.
  if (env.NODE_ENV === 'production') {
    throw new Error('DATABASE_CA_CERT is required in production so the DB certificate is verified');
  }
  logger.warn('DATABASE_CA_CERT not set: DB TLS certificate is not verified (dev only)');
  return { rejectUnauthorized: false };
}

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  ssl: sslConfig(),
  max: 5, // Supabase free tier has a small connection budget
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('connect', (client) => {
  // Schema name is validated by the env schema (lowercase/underscore only), so quoting is safe.
  client.query(`SET search_path TO "${env.DB_SCHEMA}"`).catch((err: Error) => {
    logger.error({ err }, 'failed to set search_path');
  });
});

pool.on('error', (err) => {
  logger.error({ err }, 'idle postgres client error');
});

/** Anything that can run a query: the pool, or a client inside a transaction. */
export type Db = pg.Pool | pg.PoolClient;

/** Runs fn inside a transaction on a single client; rolls back on any error. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
