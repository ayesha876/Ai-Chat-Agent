/** Entry point: builds adapters from .env, starts HTTP server, shuts down cleanly. */
import { createAdapters } from './adapters/index.js';
import { createApp } from './app.js';
import { allBusinesses } from './business/registry.js';
import { env } from './config/env.js';
import { rules } from './config/rules.js';
import { drainBackground } from './core/background.js';
import { startOrderAlerts } from './core/orderAlerts.js';
import { startOwnerSchedule } from './core/ownerSchedule.js';
import { loadSystemPrompts } from './core/prompt.js';
import { startReplyWorker } from './core/replyWorker.js';
import { startRetention } from './core/retention.js';
import { startSheetWriter } from './core/sheetWriter.js';
import { pool } from './db/pool.js';
import { seedIgnored } from './db/repos/audience.js';
import { logger } from './logger.js';

// Fail fast if a business's prompt.md or knowledge.md is missing or empty.
loadSystemPrompts();
// Phase 5B: rules.yaml ignore_numbers is only a seed; the database (ignore/unignore) wins.
try {
  const added = await seedIgnored(rules.audience.ignore_numbers);
  if (added) logger.info({ added }, 'ignore list seeded from rules.yaml');
} catch (err) {
  logger.error({ err }, 'could not seed the ignore list (run npm run migrate?)');
}
const adapters = createAdapters();
const app = createApp(adapters);
// Sends the debounced replies (one per customer turn). Pending jobs from before a restart resume.
const stopReplyWorker = startReplyWorker(adapters);
// Appends completed orders to the order sheet (orders table = outbox; retried until written).
const stopSheetWriter = startSheetWriter(adapters);
// Tells the owner about every completed order (repeated until the alert goes out).
const stopOrderAlerts = startOrderAlerts(adapters);
// Unfinished orders and the daily summary.
const stopOwnerSchedule = startOwnerSchedule(adapters);
// Only the live server deletes old message text, never a developer's computer.
const stopRetention = env.NODE_ENV === 'production' ? startRetention() : () => undefined;

const server = app.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      messaging: env.MESSAGING_PROVIDER,
      llm: env.LLM_PROVIDER === 'free' ? `free (${env.GEMINI_MODEL})` : env.LLM_PROVIDER,
      businesses: allBusinesses.map((b) => `${b.id} (${b.brandName}, AI ${b.aiEnabled ? 'on' : 'off'})`),
      alerts: env.ALERT_PROVIDER,
      classifier: adapters.classifier.name,
      sheets: env.SHEETS_PROVIDER === 'csv' ? `csv (${env.ORDERS_CSV_PATH})` : env.SHEETS_PROVIDER,
      schema: env.DB_SCHEMA,
      debounce: rules.debounce,
    },
    'server listening',
  );
});

// Slow uploads must not keep memory and connections busy (Node's default is 5 minutes).
server.requestTimeout = 30_000;

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  server.close();
  stopReplyWorker(); // jobs not started yet stay in the DB and run after restart
  stopSheetWriter(); // pending orders stay in the DB and are written after restart
  stopOrderAlerts();
  stopOwnerSchedule();
  stopRetention();
  await drainBackground();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
