/**
 * Builders for webhook payloads in Meta's exact raw format (Cloud API docs, Graph v26.0).
 * Shared by the simulator CLI and the automated tests so both send identical shapes.
 */
import { randomBytes } from 'node:crypto';

export interface BusinessIds {
  wabaId: string;
  phoneNumberId: string;
  businessNumber: string; // display_phone_number, digits only
}

export type MediaKind = 'audio' | 'image' | 'video' | 'document';

export interface ReferralInput {
  source_url: string;
  source_id: string;
  source_type: 'ad' | 'post';
  headline?: string;
  body?: string;
  media_type?: 'image' | 'video';
  image_url?: string;
  video_url?: string;
  thumbnail_url?: string;
  ctwa_clid?: string;
  welcome_message?: { text: string };
}

export interface PricingInput {
  billable: boolean;
  pricing_model: 'PMP';
  /** service, marketing, utility, authentication, referral_conversion, ... */
  category: string;
  type: 'regular' | 'free_customer_service' | 'free_entry_point';
}

export function newWamid(): string {
  return `wamid.${randomBytes(24).toString('base64')}`;
}

export function unixNow(): string {
  return String(Math.floor(Date.now() / 1000));
}

function envelope(ids: BusinessIds, field: string, value: Record<string, unknown>): object {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: ids.wabaId,
        changes: [
          {
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: ids.businessNumber, phone_number_id: ids.phoneNumberId },
              ...value,
            },
            field,
          },
        ],
      },
    ],
  };
}

function contacts(waId: string, name: string): object[] {
  return [{ profile: { name }, wa_id: waId }];
}

export interface CustomerTextInput {
  from: string;
  name: string;
  body: string;
  wamid?: string;
  timestamp?: string;
  referral?: ReferralInput;
  /** Sent inside a WhatsApp group (Groups API adds group_id to the message). */
  groupId?: string;
}

/** Incoming customer text (optionally from a Click-to-WhatsApp ad, or in a group). */
export function customerText(ids: BusinessIds, m: CustomerTextInput): object {
  return envelope(ids, 'messages', {
    contacts: contacts(m.from, m.name),
    messages: [
      {
        ...(m.referral ? { referral: m.referral } : {}),
        ...(m.groupId ? { group_id: m.groupId } : {}),
        from: m.from,
        id: m.wamid ?? newWamid(),
        timestamp: m.timestamp ?? unixNow(),
        text: { body: m.body },
        type: 'text',
      },
    ],
  });
}

export interface CustomerMediaInput {
  from: string;
  name: string;
  kind: MediaKind;
  caption?: string;
  voice?: boolean;
  wamid?: string;
}

const MIME: Record<MediaKind, string> = {
  audio: 'audio/ogg; codecs=opus',
  image: 'image/jpeg',
  video: 'video/mp4',
  document: 'application/pdf',
};

/** Incoming voice note / audio / image / video. */
export function customerMedia(ids: BusinessIds, m: CustomerMediaInput): object {
  const mediaId = String(Date.now()) + String(Math.floor(Math.random() * 1000));
  const media: Record<string, unknown> = {
    mime_type: MIME[m.kind],
    sha256: randomBytes(32).toString('base64'),
    id: mediaId,
    url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${mediaId}`,
  };
  if (m.kind === 'audio') media.voice = m.voice ?? true;
  if (m.kind !== 'audio' && m.caption) media.caption = m.caption;

  return envelope(ids, 'messages', {
    contacts: contacts(m.from, m.name),
    messages: [{ from: m.from, id: m.wamid ?? newWamid(), timestamp: unixNow(), type: m.kind, [m.kind]: media }],
  });
}

/** Owner typed a message in the WhatsApp Business app (coexistence echo). */
export function ownerEcho(ids: BusinessIds, m: { to: string; body: string; wamid?: string }): object {
  return envelope(ids, 'smb_message_echoes', {
    message_echoes: [
      {
        from: ids.businessNumber,
        to: m.to,
        id: m.wamid ?? newWamid(),
        timestamp: unixNow(),
        type: 'text',
        text: { body: m.body },
      },
    ],
  });
}

/** Delivery status for a message we sent. Pricing is only attached to one status per message. */
/** Meta's conversation object on a status (free entry point ad chats). */
export interface ConversationInput {
  id: string;
  expiresAt?: Date;
  originType: string;
}

const FAILED_TITLES: Record<number, string> = {
  131047: 'Re-engagement message',
  131049: 'This message was not delivered to maintain healthy ecosystem engagement.',
};

export function statusUpdate(
  ids: BusinessIds,
  s: {
    wamid: string;
    status: 'sent' | 'delivered' | 'read' | 'failed';
    recipient: string;
    pricing?: PricingInput;
    conversation?: ConversationInput;
    /** Meta error code for a failed status (default 131049). */
    errorCode?: number;
  },
): object {
  const errorCode = s.errorCode ?? 131049;
  const title = FAILED_TITLES[errorCode] ?? 'Message failed to send';
  return envelope(ids, 'messages', {
    statuses: [
      {
        id: s.wamid,
        status: s.status,
        timestamp: unixNow(),
        recipient_id: s.recipient,
        ...(s.conversation
          ? {
              conversation: {
                id: s.conversation.id,
                ...(s.conversation.expiresAt
                  ? { expiration_timestamp: String(Math.floor(s.conversation.expiresAt.getTime() / 1000)) }
                  : {}),
                origin: { type: s.conversation.originType },
              },
            }
          : {}),
        ...(s.pricing ? { pricing: s.pricing } : {}),
        ...(s.status === 'failed'
          ? {
              errors: [
                {
                  code: errorCode,
                  title,
                  message: title,
                  error_data: { details: 'Simulated failure' },
                  href: 'https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/',
                },
              ],
            }
          : {}),
      },
    ],
  });
}

export interface HistoryThreadInput {
  customer: string;
  messages: { fromCustomer: boolean; body: string; wamid?: string; timestamp?: string }[];
}

/** Coexistence history sync chunk (past chats from the Business app). */
export function historySync(ids: BusinessIds, threads: HistoryThreadInput[], phase = 0): object {
  return envelope(ids, 'history', {
    history: [
      {
        metadata: { phase, chunk_order: 1, progress: 100 },
        threads: threads.map((t) => ({
          id: t.customer,
          messages: t.messages.map((m) => ({
            from: m.fromCustomer ? t.customer : ids.businessNumber,
            ...(m.fromCustomer ? {} : { to: t.customer }),
            id: m.wamid ?? newWamid(),
            timestamp: m.timestamp ?? unixNow(),
            type: 'text',
            text: { body: m.body },
            history_context: { status: 'read' },
          })),
        })),
      },
    ],
  });
}

/** History webhook sent when the owner declines sharing chat history. */
export function historyDeclined(ids: BusinessIds): object {
  return envelope(ids, 'history', {
    history: [
      {
        errors: [
          {
            code: 2593109,
            title: 'History sync is turned off by the business from the WhatsApp Business app',
            message: 'History sync is turned off by the business from the WhatsApp Business app',
            error_data: { details: 'History sync declined' },
          },
        ],
      },
    ],
  });
}

/** Example referral objects (shape from Meta's Click-to-WhatsApp ad example). */
export function fbAdReferral(adId = '120226305854810726', headline = 'Chat with us'): ReferralInput {
  return {
    source_url: 'https://fb.me/3cr4Wqqkv',
    source_id: adId,
    source_type: 'ad',
    body: 'Winter sale: 20% off, free delivery all over Pakistan!',
    headline,
    media_type: 'image',
    image_url: 'https://scontent.xx.fbcdn.net/v/t45.1-sample.jpg',
    ctwa_clid: `Aff-${randomBytes(30).toString('base64url')}`,
    welcome_message: { text: 'Hi! Order karne ke liye message karein.' },
  };
}

export function igAdReferral(adId = '120226305854810999', headline = 'Shop on WhatsApp'): ReferralInput {
  return {
    source_url: 'https://www.instagram.com/p/C1sAmPlE/',
    source_id: adId,
    source_type: 'ad',
    body: 'Winter sale: 20% off, free delivery all over Pakistan!',
    headline,
    media_type: 'video',
    video_url: 'https://scontent.xx.fbcdn.net/v/t42.1-sample.mp4',
    thumbnail_url: 'https://scontent.xx.fbcdn.net/v/t45.1-thumb.jpg',
    ctwa_clid: `Aff-${randomBytes(30).toString('base64url')}`,
  };
}

export interface ContactSyncInput {
  phone: string;
  action: 'add' | 'remove';
  name?: string;
}

/** Coexistence contact sync (smb_app_state_sync): contacts added/edited or removed on the owner's phone. */
export function contactSync(ids: BusinessIds, items: ContactSyncInput[]): object {
  return envelope(ids, 'smb_app_state_sync', {
    state_sync: items.map((i) => ({
      type: 'contact',
      contact: {
        phone_number: i.phone,
        ...(i.action === 'add' && i.name ? { full_name: i.name, first_name: i.name.split(' ')[0] } : {}),
      },
      action: i.action,
      metadata: { timestamp: unixNow() },
    })),
  });
}

/** Fake contact list on the owner's phone, used by the simulator's "contacts" command. */
export const FAKE_CONTACTS: readonly { phone: string; name: string }[] = [
  { phone: '923004445566', name: 'Ammi' },
  { phone: '923007778899', name: 'Rafiq Supplier' },
  { phone: '923331112233', name: 'TCS Rider' },
];
