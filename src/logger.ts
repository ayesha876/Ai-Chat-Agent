/**
 * Structured JSON logger. Every message, AI decision, rule trigger, mode change,
 * admin command and cost event is logged through here (and to event_log in the DB).
 * Secrets are redacted defensively in case a config object is ever logged.
 */
import { pino } from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      '*.accessToken',
      '*.apiKey',
      '*.META_ACCESS_TOKEN',
      '*.META_APP_SECRET',
      '*.DATABASE_URL',
      '*.GEMINI_API_KEY',
      'headers.authorization',
      'headers["x-goog-api-key"]',
    ],
    censor: '[redacted]',
  },
});
