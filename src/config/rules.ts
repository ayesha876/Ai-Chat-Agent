/**
 * Loads and validates rules.yaml. Business rules live in that file so the owner
 * can change them without touching code. Each phase extends the schema.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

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
