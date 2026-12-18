/**
 * Environment configuration. Parsed and validated once at startup so a missing
 * or malformed secret fails fast with a clear message instead of at first use.
 */
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const digits = z.string().regex(/^\d{8,15}$/, 'digits only, with country code, no +');
const bool = z
  .enum(['true', 'false'])
  .default('true')
  .transform((v) => v === 'true');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    /** Replaces [BRAND] in the prompt of a business without its own brand_name (wood). */
    BRAND_NAME: z.string().trim().min(1).default('Test Store'),
    /** Business name shown on the public /privacy and /data-deletion pages. */
    PRIVACY_BUSINESS_NAME: z.string().trim().min(1).max(100).default('[Business Name]'),

    MESSAGING_PROVIDER: z.enum(['simulator', 'meta_test', 'meta_live']).default('simulator'),
    LLM_PROVIDER: z.enum(['mock', 'free', 'claude']).default('mock'),
    /** Google AI Studio key. Required only when LLM_PROVIDER=free. */
    GEMINI_API_KEY: z.string().optional().default(''),
    GEMINI_MODEL: z.string().regex(/^[a-z0-9.-]+$/, 'model id like gemini-3.6-flash').default('gemini-3.6-flash'),
    /** Gemini 3 thinking level. "low" keeps replies fast; empty = model default. */
    GEMINI_THINKING_LEVEL: z.enum(['', 'low', 'medium', 'high']).default('low'),
    /** Anthropic API key. Required only when LLM_PROVIDER=claude. */
    ANTHROPIC_API_KEY: z.string().optional().default(''),
    /** Claude model for customer replies. */
    REPLY_MODEL: z.string().regex(/^[a-z0-9.-]+$/, 'model id like claude-haiku-5-5').default('claude-haiku-5-5'),
    /** Claude model for short classification calls (reserved; not called yet). */
    CLASSIFIER_MODEL: z.string().regex(/^[a-z0-9.-]+$/, 'model id like claude-haiku-5-5').default('claude-haiku-5-5'),
    /** database = no sheet, orders stay in the orders table. csv = a local file, not on the live server. */
    SHEETS_PROVIDER: z.enum(['database', 'csv', 'google_sheets']).default('database'),
    /** Order sheet file when SHEETS_PROVIDER=csv (git-ignored under data/). */
    ORDERS_CSV_PATH: z.string().trim().min(1).default('data/orders.csv'),
    ALERT_PROVIDER: z.enum(['console', 'telegram', 'whatsapp']).default('console'),
    /** Approved Meta template for owner alerts outside the owner's 24h window (ALERT_PROVIDER=whatsapp). */
    ALERT_TEMPLATE_NAME: z.string().regex(/^[a-z0-9_]+$/, 'lowercase letters, digits and underscore').default('owner_alert'),
    /** Language code of that template, exactly as approved in WhatsApp Manager (e.g. en, en_US, ur). */
    ALERT_TEMPLATE_LANGUAGE: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'language code like en or en_US').default('en'),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_SSL: bool,
    DATABASE_CA_CERT: z.string().optional().default(''),
    DB_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/, 'lowercase letters, digits and underscore only')
      .default('public'),

    META_APP_SECRET: z.string().min(8),
    META_VERIFY_TOKEN: z.string().min(8),
    META_ACCESS_TOKEN: z.string().min(1),
    META_PHONE_NUMBER_ID: z.string().regex(/^\d+$/),
    META_WABA_ID: z.string().regex(/^\d+$/),
    META_BUSINESS_NUMBER: digits,
    META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v26.0'),
    /** Admin page (/admin/whatsapp). Empty or shorter than 12 characters = the page is off. */
    ADMIN_PASSWORD: z.string().optional().default(''),
    /** Meta app ID and Embedded Signup configuration ID, for the "Connect WhatsApp Business" button. */
    META_APP_ID: z.string().trim().regex(/^(\d+)?$/, 'digits only').optional().default(''),
    META_ES_CONFIG_ID: z.string().trim().regex(/^(\d+)?$/, 'digits only').optional().default(''),
    /** true = Embedded Signup onboards a number that stays on the WhatsApp Business app (coexistence). */
    META_ES_COEXISTENCE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    SIMULATOR_GRAPH_PORT: z.coerce.number().int().positive().default(4001),
    SIMULATOR_GRAPH_URL: z.url().default('http://localhost:4001'),
    SIMULATOR_WEBHOOK_URL: z.url().default('http://localhost:3000/webhook'),

    OWNER_ADMIN_NUMBER: digits,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.LLM_PROVIDER === 'free' && cfg.GEMINI_API_KEY.trim().length < 20) {
      ctx.addIssue({ code: 'custom', path: ['GEMINI_API_KEY'], message: 'required when LLM_PROVIDER=free' });
    }
    if (cfg.NODE_ENV === 'production' && cfg.SHEETS_PROVIDER === 'csv') {
      ctx.addIssue({
        code: 'custom',
        path: ['SHEETS_PROVIDER'],
        message: 'csv is a file on the server, which is erased at every deploy: use database',
      });
    }
    if (cfg.ALERT_PROVIDER === 'whatsapp' && cfg.OWNER_ADMIN_NUMBER === cfg.META_BUSINESS_NUMBER) {
      ctx.addIssue({
        code: 'custom',
        path: ['OWNER_ADMIN_NUMBER'],
        message: 'must be your personal number, not the business number (WhatsApp cannot message itself)',
      });
    }
    if (cfg.LLM_PROVIDER === 'claude' && cfg.ANTHROPIC_API_KEY.trim().length < 20) {
      ctx.addIssue({ code: 'custom', path: ['ANTHROPIC_API_KEY'], message: 'required when LLM_PROVIDER=claude' });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration (check your .env):\n${problems}`);
  }
  return result.data;
}

export const env: Env = parseEnv(process.env);
