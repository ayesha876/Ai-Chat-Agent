/**
 * Validates the model's JSON reply:
 *   {"reply": "...", "action": "reply | order_complete | handoff", "handoff_reason": "...", "order": {...}}
 * Anything that does not fit is "invalid" and the caller retries once, then hands off silently.
 */
import { z } from 'zod';

export type AgentAction = 'reply' | 'order_complete' | 'handoff';

export interface AgentDecision {
  reply: string;
  action: AgentAction;
  handoffReason?: string;
  order?: Record<string, unknown>;
}

export type ParseResult = { ok: true; decision: AgentDecision } | { ok: false; error: string };

/** WhatsApp text limit is 4096; a sales reply of 1-3 sentences is far below this. */
const MAX_REPLY_CHARS = 1500;

const outputSchema = z
  .object({
    reply: z.string().trim().min(1, 'reply is empty').max(MAX_REPLY_CHARS, 'reply is too long'),
    action: z.enum(['reply', 'order_complete', 'handoff']),
    handoff_reason: z.string().nullish(),
    order: z.record(z.string(), z.unknown()).nullish(),
  })
  .superRefine((o, ctx) => {
    if (o.action === 'order_complete' && (!o.order || Object.keys(o.order).length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['order'], message: 'order_complete needs the order details' });
    }
  });

/** Removes a ```json ... ``` fence if the model added one despite JSON mode. */
function stripFence(text: string): string {
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  return m?.[1] ?? text.trim();
}

export function parseAgentOutput(text: string): ParseResult {
  if (!text.trim()) return { ok: false, error: 'empty output' };

  let json: unknown;
  try {
    json = JSON.parse(stripFence(text));
  } catch (err) {
    return { ok: false, error: `not JSON: ${(err as Error).message}` };
  }

  const result = outputSchema.safeParse(json);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    return { ok: false, error: `wrong shape: ${problems}` };
  }

  const o = result.data;
  const reason = o.handoff_reason?.trim();
  return {
    ok: true,
    decision: {
      reply: o.reply,
      action: o.action,
      ...(o.action === 'handoff' ? { handoffReason: reason || 'unspecified' } : {}),
      ...(o.order && Object.keys(o.order).length > 0 ? { order: o.order } : {}),
    },
  };
}
