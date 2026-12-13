/**
 * Short, safe summary of a webhook request for the info log: which fields Meta sent,
 * how many messages and statuses, and the senders masked to their last 4 digits.
 * Never message text, never a full phone number. Never throws on odd payloads.
 */

const MAX_SENDERS = 10;

export interface WebhookSummary {
  object: string | null;
  fields: string[];
  messages: number;
  statuses: number;
  from: string[];
}

export function maskPhone(phone: unknown): string {
  if (typeof phone !== 'string') return '?';
  return `****${phone.length > 4 ? phone.slice(-4) : ''}`;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function prop(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

export function describeWebhook(payload: unknown): WebhookSummary {
  const object = prop(payload, 'object');
  const fields = new Set<string>();
  const senders = new Set<string>();
  let messages = 0;
  let statuses = 0;

  for (const entry of asArray(prop(payload, 'entry'))) {
    for (const change of asArray(prop(entry, 'changes'))) {
      const field = prop(change, 'field');
      if (typeof field === 'string') fields.add(field);
      const value = prop(change, 'value');
      const msgs = asArray(prop(value, 'messages'));
      messages += msgs.length;
      statuses += asArray(prop(value, 'statuses')).length;
      for (const m of msgs) {
        if (senders.size < MAX_SENDERS) senders.add(maskPhone(prop(m, 'from')));
      }
    }
  }

  return {
    object: typeof object === 'string' ? object : null,
    fields: [...fields],
    messages,
    statuses,
    from: [...senders],
  };
}
