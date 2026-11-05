/** Entry point: builds adapters from .env, starts HTTP server, shuts down cleanly. */
import { createAdapters } from './adapters/index.js';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { rules } from './config/rules.js';
import { drainBackground } from './core/background.js';
import { systemPrompt } from './core/prompt.js';
import { startReplyWorker } from './core/replyWorker.js';
import { pool } from './db/pool.js';
import { logger } from './logger.js';

// Fail fast if prompts/sales_agent.md or knowledge/products.md is missing or empty.
systemPrompt();
const adapters = createAdapters();
const app = createApp(adapters);
// Sends the debounced replies (one per customer turn). Pending jobs from before a restart resume.
const stopReplyWorker = startReplyWorker(adapters);

const server = app.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      messaging: env.MESSAGING_PROVIDER,
      llm: env.LLM_PROVIDER === 'free' ? `free (${env.GEMINI_MODEL})` : env.LLM_PROVIDER,
      brand: env.BRAND_NAME,
      alerts: env.ALERT_PROVIDER,
      schema: env.DB_SCHEMA,
      debounce: rules.debounce,
    },
    'server listening',
  );
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  server.close();
  stopReplyWorker(); // jobs not started yet stay in the DB and run after restart
  await drainBackground();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
