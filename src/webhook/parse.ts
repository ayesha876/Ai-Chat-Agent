/**
 * Converts a raw Meta webhook payload into internal events.
 * Pure function (no I/O) so it is fully unit-testable. Malformed items are
 * skipped and reported in `problems` instead of failing the whole batch,
 * because Meta may batch many updates into one POST.
 */
import { z } from 'zod';
import type {
  ContactSyncEvent,
  CustomerMessageEvent,
  HistoryEvent,
  HistoryMessage,
  InboundEvent,
  MediaInfo,
  MessageContent,
  OwnerEchoEvent,
  Referral,
  StatusEvent,
} from './types.js';

const MEDIA_TYPES = ['audio', 'image', 'video', 'document', 'sticker'] as const;

const optStr = z.string().optional();
/** Unix seconds, bounded so it always converts to a valid Date (up to year ~5138). */
const unixTs = z.string().regex(/^\d{1,11}$/);
const mediaSchema = z.looseObject({
  id: optStr,
  mime_type: optStr,
  sha256: optStr,
  url: optStr,
  voice: z.boolean().optional(),
  caption: optStr,
  filename: optStr,
});

const messageSchema = z.looseObject({
  id: z.string().min(1),
  timestamp: unixTs,
  type: z.string().min(1),
  from: optStr,
  to: optStr,
  text: z.looseObject({ body: z.string() }).optional(),
  audio: mediaSchema.optional(),
  image: mediaSchema.optional(),
  video: mediaSchema.optional(),
  document: mediaSchema.optional(),
  sticker: mediaSchema.optional(),
  button: z.looseObject({ text: optStr }).optional(),
  interactive: z
    .looseObject({
      button_reply: z.looseObject({ title: optStr }).optional(),
      list_reply: z.looseObject({ title: optStr }).optional(),
    })
    .optional(),
  reaction: z.looseObject({ emoji: optStr }).optional(),
  context: z.looseObject({ id: optStr }).optional(),
  /** Present when the message was sent in a WhatsApp group (Groups API): the bot never answers groups. */
  group_id: optStr,
  referral: z
    .looseObject({
      source_url: optStr,
      source_id: optStr,
      source_type: optStr,
      body: optStr,
      headline: optStr,
      media_type: optStr,
      image_url: optStr,
      video_url: optStr,
      thumbnail_url: optStr,
      ctwa_clid: optStr,
      welcome_message: z.looseObject({ text: optStr }).optional(),
    })
    .optional(),
});
type RawMessage = z.infer<typeof messageSchema>;

const statusSchema = z.looseObject({
  id: z.string().min(1),
  status: z.string().min(1),
  timestamp: unixTs,
  recipient_id: z.string(),
  pricing: z
    .looseObject({
      billable: z.boolean().optional(),
      pricing_model: optStr,
      category: optStr,
      type: optStr,
      subtype: optStr,
    })
    .optional(),
  // Since Graph v24 only sent for free entry point (ad) conversations; expiry only on "sent".
  // Meta sends expiration_timestamp as a string or a number depending on the version.
  conversation: z
    .looseObject({
      id: optStr,
      expiration_timestamp: z.union([unixTs, z.number().int().nonnegative().max(99_999_999_999)]).optional(),
      origin: z.looseObject({ type: optStr }).optional(),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

const changeSchema = z.looseObject({
  field: z.string(),
  value: z.looseObject({
    metadata: z.looseObject({ phone_number_id: optStr }).optional(),
    contacts: z.array(z.looseObject({ wa_id: optStr, profile: z.looseObject({ name: optStr }).optional() })).optional(),
    messages: z.array(z.unknown()).optional(),
    statuses: z.array(z.unknown()).optional(),
    message_echoes: z.array(z.unknown()).optional(),
    history: z.array(z.unknown()).optional(),
    state_sync: z.array(z.unknown()).optional(),
  }),
});

const envelopeSchema = z.looseObject({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.looseObject({ id: optStr, changes: z.array(z.unknown()) })),
});

const historyItemSchema = z.looseObject({
  metadata: z
    .looseObject({ phase: z.number().optional(), chunk_order: z.number().optional(), progress: z.number().optional() })
    .optional(),
  threads: z.array(z.looseObject({ id: z.string(), messages: z.array(z.unknown()) })).optional(),
  errors: z.array(z.unknown()).optional(),
});

export interface ParseResult {
  events: InboundEvent[];
  problems: string[];
}

function toDate(unixSeconds: string): Date {
  return new Date(Number(unixSeconds) * 1000);
}

function extractMedia(msg: RawMessage): MediaInfo | undefined {
  for (const t of MEDIA_TYPES) {
    const m = msg[t];
    if (m) {
      return {
        id: m.id,
        mimeType: m.mime_type,
        sha256: m.sha256,
        url: m.url,
        voice: t === 'audio' ? m.voice ?? false : undefined,
        filename: m.filename,
      };
    }
  }
  return undefined;
}

function extractText(msg: RawMessage): string | undefined {
  if (msg.text) return msg.text.body;
  for (const t of MEDIA_TYPES) {
    const caption = msg[t]?.caption;
    if (caption) return caption;
  }
  return (
    msg.button?.text ??
    msg.interactive?.button_reply?.title ??
    msg.interactive?.list_reply?.title ??
    msg.reaction?.emoji
  );
}

function extractContent(msg: RawMessage): MessageContent {
  return {
    wamid: msg.id,
    timestamp: toDate(msg.timestamp),
    type: msg.type,
    text: extractText(msg),
    media: extractMedia(msg),
    contextWamid: msg.context?.id,
  };
}

function parseMessages(
  items: unknown[],
  contactNames: Map<string, string>,
  problems: string[],
): CustomerMessageEvent[] {
  const out: CustomerMessageEvent[] = [];
  for (const item of items) {
    const r = messageSchema.safeParse(item);
    if (!r.success || !r.data.from) {
      problems.push('skipped malformed customer message');
      continue;
    }
    out.push({
      kind: 'customer_message',
      ...extractContent(r.data),
      from: r.data.from,
      profileName: contactNames.get(r.data.from),
      referral: r.data.referral as Referral | undefined,
      ...(r.data.group_id ? { groupId: r.data.group_id } : {}),
      raw: item,
    });
  }
  return out;
}

function parseStatuses(items: unknown[], problems: string[]): StatusEvent[] {
  const out: StatusEvent[] = [];
  for (const item of items) {
    const r = statusSchema.safeParse(item);
    if (!r.success) {
      problems.push('skipped malformed status');
      continue;
    }
    const conv = r.data.conversation;
    const expiry = conv?.expiration_timestamp;
    out.push({
      kind: 'status',
      wamid: r.data.id,
      status: r.data.status,
      recipient: r.data.recipient_id,
      timestamp: toDate(r.data.timestamp),
      pricing: r.data.pricing,
      ...(conv
        ? {
            conversation: {
              ...(expiry !== undefined ? { expiresAt: toDate(String(expiry)) } : {}),
              ...(conv.origin?.type ? { originType: conv.origin.type } : {}),
            },
          }
        : {}),
      errors: r.data.errors,
      raw: item,
    });
  }
  return out;
}

function parseEchoes(items: unknown[], problems: string[]): OwnerEchoEvent[] {
  const out: OwnerEchoEvent[] = [];
  for (const item of items) {
    const r = messageSchema.safeParse(item);
    if (!r.success || !r.data.to) {
      problems.push('skipped malformed message echo');
      continue;
    }
    out.push({ kind: 'owner_echo', ...extractContent(r.data), to: r.data.to, raw: item });
  }
  return out;
}

function parseHistory(items: unknown[], problems: string[]): InboundEvent[] {
  const out: InboundEvent[] = [];
  for (const item of items) {
    const r = historyItemSchema.safeParse(item);
    if (!r.success) {
      problems.push('skipped malformed history chunk');
      continue;
    }
    if (r.data.errors?.length) {
      out.push({ kind: 'history_error', errors: r.data.errors });
      continue;
    }
    const threads: HistoryEvent['threads'] = [];
    for (const thread of r.data.threads ?? []) {
      const messages: HistoryMessage[] = [];
      for (const m of thread.messages) {
        const mr = messageSchema.safeParse(m);
        if (!mr.success || !mr.data.from) {
          problems.push('skipped malformed history message');
          continue;
        }
        messages.push({ ...extractContent(mr.data), from: mr.data.from, to: mr.data.to });
      }
      threads.push({ customer: thread.id, messages });
    }
    out.push({
      kind: 'history',
      phase: r.data.metadata?.phase,
      chunkOrder: r.data.metadata?.chunk_order,
      progress: r.data.metadata?.progress,
      threads,
    });
  }
  return out;
}

/**
 * Coexistence contact sync (smb_app_state_sync): contacts the owner adds, edits ("add") or
 * removes ("remove") in the WhatsApp Business app. Entries without a phone number (users who
 * adopted a username) or with another type are skipped.
 */
const stateSyncSchema = z.looseObject({
  type: z.string(),
  action: z.string(),
  contact: z.looseObject({ phone_number: optStr, full_name: optStr, first_name: optStr }).optional(),
});

function parseContactSync(items: unknown[], problems: string[]): InboundEvent[] {
  const contacts: ContactSyncEvent['contacts'] = [];
  for (const item of items) {
    const r = stateSyncSchema.safeParse(item);
    if (!r.success) {
      problems.push('skipped malformed contact sync entry');
      continue;
    }
    if (r.data.type !== 'contact' || (r.data.action !== 'add' && r.data.action !== 'remove')) continue;
    const waId = r.data.contact?.phone_number?.replace(/\D/g, '');
    if (!waId) continue;
    const name = r.data.contact?.full_name ?? r.data.contact?.first_name;
    contacts.push({ waId, action: r.data.action, ...(name ? { name } : {}) });
  }
  return contacts.length ? [{ kind: 'contact_sync', contacts }] : [];
}

function parseChange(change: z.infer<typeof changeSchema>, problems: string[]): InboundEvent[] {
  const { field, value } = change;
  switch (field) {
    case 'messages': {
      const names = new Map<string, string>();
      for (const c of value.contacts ?? []) {
        if (c.wa_id && c.profile?.name) names.set(c.wa_id, c.profile.name);
      }
      return [
        ...parseMessages(value.messages ?? [], names, problems),
        ...parseStatuses(value.statuses ?? [], problems),
      ];
    }
    case 'smb_message_echoes':
      return parseEchoes(value.message_echoes ?? [], problems);
    case 'history':
      return parseHistory(value.history ?? [], problems);
    case 'smb_app_state_sync':
      return parseContactSync(value.state_sync ?? [], problems);
    case 'account_update':
      return [{ kind: 'account_update', field, raw: value }];
    default:
      return [{ kind: 'unknown', field, raw: value }];
  }
}

export interface ParseOptions {
  /** When set, changes addressed to a different business number are skipped. */
  phoneNumberId?: string;
}

export function parseWebhook(payload: unknown, opts: ParseOptions = {}): ParseResult {
  const problems: string[] = [];
  const env = envelopeSchema.safeParse(payload);
  if (!env.success) return { events: [], problems: ['not a whatsapp_business_account webhook'] };

  const events: InboundEvent[] = [];
  for (const entry of env.data.entry) {
    for (const rawChange of entry.changes) {
      const change = changeSchema.safeParse(rawChange);
      if (!change.success) {
        problems.push('skipped malformed change');
        continue;
      }
      const targetId = change.data.value.metadata?.phone_number_id;
      if (opts.phoneNumberId && targetId && targetId !== opts.phoneNumberId) {
        problems.push(`skipped change for other phone_number_id ${targetId}`);
        continue;
      }
      events.push(...parseChange(change.data, problems));
    }
  }
  return { events, problems };
}

/** Field names in a payload, for the webhook_events log. */
export function webhookFields(payload: unknown): string[] {
  const env = envelopeSchema.safeParse(payload);
  if (!env.success) return [];
  const fields = new Set<string>();
  for (const entry of env.data.entry) {
    for (const c of entry.changes) {
      const f = (c as { field?: unknown })?.field;
      if (typeof f === 'string') fields.add(f);
    }
  }
  return [...fields];
}
