/** Shared setup for integration tests: real Postgres ("test" schema) + in-process fake Graph API. */
import request from 'supertest';
import type { Express } from 'express';
import { type Adapters, createAdapters } from '../../src/adapters/index.js';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { drainBackground } from '../../src/core/background.js';
import { processDueJobs } from '../../src/core/replyWorker.js';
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

/**
 * `newChats`: 'wood' (default) = every chat is already a wood chat, as before the printing business;
 * 'unrouted' = new chats have no business yet, as in production (tests of the routing itself).
 */
export async function setup(
  newChats: 'wood' | 'unrouted' = 'wood',
): Promise<{ app: Express; graph: FakeGraph; adapters: Adapters }> {
  requireDb();
  await resetDb();
  if (newChats === 'wood') await pool.query(`ALTER TABLE "test".conversations ALTER COLUMN business_id SET DEFAULT 'wood'`);
  const graph = await startFakeGraph({ port: env.SIMULATOR_GRAPH_PORT, accessToken: env.META_ACCESS_TOKEN });
  const adapters = createAdapters();
  const app = createApp(adapters);
  return { app, graph, adapters };
}

const SETTLE_ROUNDS = 20;
const HOUR_MS = 3_600_000;

/**
 * Runs everything that is pending as if the debounce window had passed: background work,
 * then every due reply job (repeatedly, since a job can be re-queued by a newer message).
 */
export async function settle(adapters: Adapters): Promise<void> {
  const later = new Date(Date.now() + HOUR_MS);
  for (let i = 0; i < SETTLE_ROUNDS; i++) {
    await drainBackground();
    if ((await processDueJobs(adapters, later)) === 0) break;
  }
  await drainBackground();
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
