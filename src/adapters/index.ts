/**
 * Adapter factory. Switching free -> real services is a .env change only.
 * Providers not built yet fail at startup with a clear message, never silently.
 */
import { env } from '../config/env.js';
import { rules } from '../config/rules.js';
import * as adminCommands from '../db/repos/adminCommands.js';
import { ConsoleAlertProvider } from './alerts/console.js';
import type { AlertProvider } from './alerts/types.js';
import { WhatsAppAlertProvider } from './alerts/whatsapp.js';
import { ClaudeClassifier, type ClassifierProvider, MockClassifier, NoClassifier } from './llm/classifier.js';
import { ClaudeProvider } from './llm/claude.js';
import { GeminiProvider } from './llm/gemini.js';
import { MockLLMProvider } from './llm/mock.js';
import { ClaudeSummarizer, MockSummarizer, NoSummarizer, type SummaryProvider } from './llm/summarizer.js';
import type { LLMProvider } from './llm/types.js';
import { GraphMessagingProvider } from './messaging/graphClient.js';
import type { MessagingProvider } from './messaging/types.js';
import { CsvSheetsProvider } from './sheets/csv.js';
import type { SheetsProvider } from './sheets/types.js';

const META_GRAPH_URL = 'https://graph.facebook.com';

function notYet(kind: string, value: string, phase: number): never {
  throw new Error(`${kind}=${value} is not implemented yet (planned for Phase ${phase}).`);
}

export function createMessagingProvider(): MessagingProvider {
  const baseUrl = env.MESSAGING_PROVIDER === 'simulator' ? env.SIMULATOR_GRAPH_URL : META_GRAPH_URL;
  return new GraphMessagingProvider({
    baseUrl,
    version: env.META_GRAPH_VERSION,
    phoneNumberId: env.META_PHONE_NUMBER_ID,
    accessToken: env.META_ACCESS_TOKEN,
  });
}

export function createLLMProvider(): LLMProvider {
  switch (env.LLM_PROVIDER) {
    case 'mock':
      return new MockLLMProvider();
    case 'free':
      return new GeminiProvider({
        apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL,
        thinkingLevel: env.GEMINI_THINKING_LEVEL,
      });
    case 'claude':
      return new ClaudeProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.REPLY_MODEL });
  }
}

/** Phase 5B audience check. Follows LLM_PROVIDER; the Gemini backup has none (all = customer). */
export function createClassifier(): ClassifierProvider {
  switch (env.LLM_PROVIDER) {
    case 'mock':
      return new MockClassifier();
    case 'free':
      return new NoClassifier();
    case 'claude':
      return new ClaudeClassifier({ apiKey: env.ANTHROPIC_API_KEY, model: env.CLASSIFIER_MODEL });
  }
}

/** Summaries of long chats. Follows LLM_PROVIDER; the Gemini backup has none. */
export function createSummarizer(): SummaryProvider {
  switch (env.LLM_PROVIDER) {
    case 'mock':
      return new MockSummarizer();
    case 'free':
      return new NoSummarizer();
    case 'claude':
      return new ClaudeSummarizer({ apiKey: env.ANTHROPIC_API_KEY, model: env.REPLY_MODEL });
  }
}

/** Alerts over WhatsApp reuse the same Graph API client as customer messages. */
export function createAlertProvider(messaging: MessagingProvider): AlertProvider {
  switch (env.ALERT_PROVIDER) {
    case 'console':
      return new ConsoleAlertProvider(env.NODE_ENV !== 'production');
    case 'whatsapp':
      return new WhatsAppAlertProvider({
        messaging,
        ownerNumber: env.OWNER_ADMIN_NUMBER,
        templateName: env.ALERT_TEMPLATE_NAME,
        templateLanguage: env.ALERT_TEMPLATE_LANGUAGE,
        safetyMinutes: rules.windows.safety_minutes,
        lastOwnerMessageAt: () => adminCommands.lastReceivedAt(),
      });
    case 'telegram':
      return notYet('ALERT_PROVIDER', env.ALERT_PROVIDER, 9);
  }
}

/** null = no sheet: the orders stay in the database only. */
export function createSheetsProvider(provider = env.SHEETS_PROVIDER): SheetsProvider | null {
  switch (provider) {
    case 'database':
      return null;
    case 'csv':
      return new CsvSheetsProvider(env.ORDERS_CSV_PATH);
    case 'google_sheets':
      return notYet('SHEETS_PROVIDER', 'google_sheets', 9);
  }
}

export interface Adapters {
  messaging: MessagingProvider;
  llm: LLMProvider;
  classifier: ClassifierProvider;
  summarizer: SummaryProvider;
  alerts: AlertProvider;
  sheets: SheetsProvider | null;
}

export function createAdapters(): Adapters {
  const messaging = createMessagingProvider();
  return {
    messaging,
    llm: createLLMProvider(),
    classifier: createClassifier(),
    summarizer: createSummarizer(),
    alerts: createAlertProvider(messaging),
    sheets: createSheetsProvider(),
  };
}
