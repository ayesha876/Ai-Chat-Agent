/**
 * Test environment. Loads .env (for DATABASE_URL only), then forces safe test values:
 * isolated "test" schema, simulator messaging, mock LLM, silent logs, test secrets.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const url = process.env.DATABASE_URL ?? '';
process.env.HAS_REAL_DB = url && !url.includes('YOUR_PASSWORD') ? '1' : '';
if (!process.env.HAS_REAL_DB) delete process.env.DATABASE_URL;

Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DB_SCHEMA: 'test',
  MESSAGING_PROVIDER: 'simulator',
  LLM_PROVIDER: 'mock',
  SHEETS_PROVIDER: 'csv',
  // Never the real order sheet: a throwaway file per test run.
  ORDERS_CSV_PATH: join(tmpdir(), `wa-agent-test-orders-${process.pid}.csv`),
  ALERT_PROVIDER: 'console',
  META_APP_SECRET: 'test_app_secret_123',
  META_VERIFY_TOKEN: 'test_verify_token',
  META_ACCESS_TOKEN: 'test_access_token',
  META_PHONE_NUMBER_ID: '100000000000001',
  META_WABA_ID: '200000000000001',
  META_BUSINESS_NUMBER: '923000000000',
  META_GRAPH_VERSION: 'v26.0',
  OWNER_ADMIN_NUMBER: '923111111111',
  SIMULATOR_GRAPH_PORT: '4911',
  SIMULATOR_GRAPH_URL: 'http://127.0.0.1:4911',
});

// Unit tests never touch the DB; a placeholder URL lets config load without one.
process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit';
