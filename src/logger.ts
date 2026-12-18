/**
 * Structured JSON logger. Every message, AI decision, rule trigger, mode change,
 * admin command and cost event is logged through here (and to event_log in the DB).
 * Secrets are redacted defensively in case a config object is ever logged.
 */
import { type LoggerOptions, pino } from 'pino';

/** Error messages can quote what the customer or the AI wrote, or contain a phone number. */
export const cleanError = (message: string): string =>
  message.replace(/(["'`]).*\1/gs, '"..."').replace(/\+?\d[\d\s-]{6,}\d/g, '[number]').slice(0, 300);

/** "***4567" */
export const maskPhone = (phone: string): string => `***${phone.slice(-4)}`;

/** Only known-safe parts of an error: database errors also carry the stored values (`detail`). */
function safeError(err: unknown): unknown {
  if (!(err instanceof Error)) return { message: cleanError(String(err)) };
  const { code, status } = err as { code?: unknown; status?: unknown };
  return {
    type: err.name,
    message: cleanError(err.message),
    ...(code !== undefined && { code }),
    ...(status !== undefined && { status }),
    stack: err.stack?.split('\n').filter((line) => /^\s+at /.test(line)).join('\n'),
    ...(err.cause !== undefined && { cause: safeError(err.cause) }),
  };
}

export const loggerOptions: LoggerOptions = {
  level: process.env.LOG_LEVEL ?? 'info',
  serializers: { err: safeError },
  redact: {
    paths: [
      '*.accessToken',
      '*.apiKey',
      '*.META_ACCESS_TOKEN',
      '*.META_APP_SECRET',
      '*.ADMIN_PASSWORD',
      '*.appSecret',
      '*.password',
      '*.DATABASE_URL',
      '*.GEMINI_API_KEY',
      '*.ANTHROPIC_API_KEY',
      'headers["x-api-key"]',
      'headers.authorization',
      'headers["x-goog-api-key"]',
    ],
    censor: '[redacted]',
  },
};

export const logger = pino(loggerOptions);
