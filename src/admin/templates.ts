/**
 * Checks the "Create template" form before it goes to Meta, with messages a person can act on,
 * and builds the Graph API payload (one BODY component, UTILITY, English).
 */
import { z } from 'zod';

const MAX_BODY = 1024;
const MAX_EXAMPLE = 200;

export const templateFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Template name is required')
    .max(512, 'Template name is too long')
    .regex(/^[a-z0-9_]+$/, 'Template name: only lowercase letters, digits and underscore'),
  category: z.literal('UTILITY', { error: 'Category must be UTILITY' }),
  language: z.literal('en', { error: 'Language must be en' }),
  body: z.string().trim().min(1, 'Body text is required').max(MAX_BODY, `Body text: at most ${MAX_BODY} characters`),
  /** One example value per variable, in order ({{1}}, {{2}}, ...). */
  examples: z.array(z.string().trim().min(1).max(MAX_EXAMPLE)).max(20).default([]),
});

export type TemplateForm = z.infer<typeof templateFormSchema>;

export type TemplateCheck = { ok: true; payload: Record<string, unknown> } | { ok: false; error: string };

/** Variables in order of first use, e.g. "{{1}} ... {{2}}" -> [1, 2]. */
function variablesIn(body: string): number[] {
  const found = [...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return [...new Set(found)];
}

export function checkTemplate(input: unknown): TemplateCheck {
  const parsed = templateFormSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid template' };
  const form = parsed.data;

  const vars = variablesIn(form.body);
  const sorted = [...vars].sort((a, b) => a - b);
  if (sorted.some((n, i) => n !== i + 1)) {
    return { ok: false, error: 'Variables must be numbered {{1}}, {{2}}, ... without gaps' };
  }
  if (/^\{\{\s*\d+\s*\}\}/.test(form.body) || /\{\{\s*\d+\s*\}\}[\s.!?]*$/.test(form.body)) {
    return { ok: false, error: 'Meta does not allow a variable at the start or end of the body: add text around it' };
  }
  if (form.examples.length !== vars.length) {
    return {
      ok: false,
      error: vars.length
        ? `Give one example value per variable (${vars.length} needed, ${form.examples.length} given)`
        : 'Example values are only needed when the body has variables like {{1}}',
    };
  }

  const bodyComponent: Record<string, unknown> = { type: 'BODY', text: form.body };
  const component = vars.length ? { ...bodyComponent, example: { body_text: [form.examples] } } : bodyComponent;
  return {
    ok: true,
    payload: { name: form.name, category: form.category, language: form.language, components: [component] },
  };
}
