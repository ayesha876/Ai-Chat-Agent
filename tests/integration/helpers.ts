/** Shared setup for integration tests: real Postgres ("test" schema) + in-process fake Graph API. */
import request from 'supertest';
import type { Express } from 'express';
import { createAdapters } from '../../src/adapters/index.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { pool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { computeSignature } from '../../src/webhook/signature.js';
import { type FakeGraph, startFakeGraph } from '../../simulator/fakeGraph.js';
import type { BusinessIds } from '../../simulator/payloads.js';

export const ids: BusinessIds = {
  wabaId: env.META_WABA_ID,
  phoneNumberId: env.META_PHONE_NUMBER_ID,
  businessNumber: env.META_BUSINESS_NUMBER,
};

export function requireDb(): void {
  if (!process.env.HAS_REAL_DB) {
    throw new Error('Integration tests need DATABASE_URL in .env (Supabase session pooler URL).');
  }
  if (env.DB_SCHEMA !== 'test') throw new Error('Refusing to run integration tests outside the "test" schema');
}

/** Drops and recreates ONLY the "test" schema. */
export async function resetDb(): Promise<void> {
  await pool.query('DROP SCHEMA IF EXISTS "test" CASCADE');
  await runMigrations('test');
}

export async function setup(): Promise<{ app: Express; graph: FakeGraph }> {
  requireDb();
  await resetDb();
  const graph = await startFakeGraph({ port: env.SIMULATOR_GRAPH_PORT, accessToken: env.META_ACCESS_TOKEN });
  const app = createApp(createAdapters());
  return { app, graph };
}

export function postSigned(app: Express, payload: unknown, signature?: string) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return request(app)
    .post('/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', signature ?? computeSignature(raw, env.META_APP_SECRET))
    .send(raw);
}

export async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}
