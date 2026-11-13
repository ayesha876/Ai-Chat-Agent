/**
 * Loads and validates rules.yaml. Business rules live in that file so the owner
 * can change them without touching code. Each phase extends the schema.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const rulesSchema = z.object({
  entry_points: z.object({
    free_window_hours: z.number().positive().max(24 * 30),
  }),
  agent: z.object({
    history_messages: z.number().int().min(1).max(100),
    reply_delay: z
      .object({
        min_seconds: z.number().min(0).max(20),
        seconds_per_char: z.number().min(0).max(1),
        // WhatsApp hides the typing indicator after 25 seconds.
        max_seconds: z.number().min(0).max(25),
      })
      .refine((d) => d.max_seconds >= d.min_seconds, 'max_seconds must be >= min_seconds'),
  }),
  debounce: z
    .object({
      quiet_seconds: z.number().min(0).max(60),
      max_wait_seconds: z.number().min(0).max(120),
    })
    .refine((d) => d.max_wait_seconds >= d.quiet_seconds, 'max_wait_seconds must be >= quiet_seconds'),
  no_reply: z.object({
    phrases: z.array(z.string().trim().min(1)).max(500),
  }),
  order: z.object({
    required_fields: z.array(z.enum(['name', 'phone', 'city', 'address', 'quantity', 'product'])).min(1),
    draft_expiry_hours: z.number().positive().max(24 * 30),
    cities: z.array(z.string().trim().min(2)).max(500),
  }),
  handoff_rules: z.object({
    rules: z
      .array(
        z.object({
          name: z.string().regex(/^[a-z][a-z0-9_]*$/, 'lowercase name like refund or human_request'),
          reason: z.string().trim().min(1),
          phrases: z.array(z.string().trim().min(2)).min(1),
          unless: z.array(z.string().trim().min(2)).optional(),
        }),
      )
      .refine((r) => new Set(r.map((x) => x.name)).size === r.length, 'rule names must be unique'),
    holding_replies: z.object({
      english: z.string(),
      roman_urdu: z.string(),
      urdu: z.string(),
    }),
  }),
  mode: z.object({
    auto_return_minutes: z.number().int().min(0).max(7 * 24 * 60),
    auto_return_unanswered_handoffs: z.boolean(),
  }),
  admin: z.object({
    timezone: z.string().refine(isTimeZone, 'IANA time zone like Asia/Karachi'),
  }),
  windows: z.object({
    safety_minutes: z.number().int().min(0).max(120),
  }),
  cost: z
    .object({
      free_service_messages_per_month: z.number().int().min(0).max(1_000_000),
      alert_at: z.array(z.number().int().positive()).max(10),
      currency: z.string().trim().min(1).max(10),
      // Per billable message, by Meta category. Empty (null) = not set: the report says so.
      rates: z.record(z.string().regex(/^[a-z_]+$/), z.number().nonnegative().nullable()).default({}),
    })
    .refine((c) => new Set(c.alert_at).size === c.alert_at.length, 'alert_at values must be unique'),
});

export type Rules = z.infer<typeof rulesSchema>;

export function loadRules(filePath = resolve(process.cwd(), 'rules.yaml')): Rules {
  let raw: unknown;
  try {
    raw = parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read rules file at ${filePath}: ${(err as Error).message}`);
  }
  const result = rulesSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid rules.yaml:\n${problems}`);
  }
  return result.data;
}

export const rules: Rules = loadRules();
