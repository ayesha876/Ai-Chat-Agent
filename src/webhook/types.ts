/**
 * Internal event types. The webhook parser converts Meta's raw payloads into these,
 * so the rest of the app never depends on Meta's JSON shape. A BSP adapter in
 * Phase 9 only has to produce the same events.
 */

export interface MediaInfo {
  id?: string;
  mimeType?: string;
  sha256?: string;
  url?: string;
  voice?: boolean; // audio only: true when recorded with the voice-note button
  filename?: string;
}

/** Click-to-WhatsApp ad referral, exactly as Meta sends it (snake_case kept). */
export interface Referral {
  source_url?: string;
  source_id?: string; // ad id
  source_type?: string; // "ad" | "post"
  body?: string;
  headline?: string;
  media_type?: string;
  image_url?: string;
  video_url?: string;
  thumbnail_url?: string;
  ctwa_clid?: string;
  welcome_message?: { text?: string };
}

export interface MessageContent {
  wamid: string;
  timestamp: Date;
  type: string;
  text?: string; // text body, media caption, button/interactive title, reaction emoji
  media?: MediaInfo;
  contextWamid?: string;
}

export interface CustomerMessageEvent extends MessageContent {
  kind: 'customer_message';
  from: string;
  profileName?: string;
  referral?: Referral;
  /** Set when the message came from a WhatsApp group (never answered). */
  groupId?: string;
  raw: unknown;
}

/** Contacts added/edited ("add") or removed ("remove") on the owner's WhatsApp Business app. */
export interface ContactSyncEvent {
  kind: 'contact_sync';
  contacts: { waId: string; action: 'add' | 'remove'; name?: string }[];
}

/** Message the owner typed in the WhatsApp Business app (coexistence echo). */
export interface OwnerEchoEvent extends MessageContent {
  kind: 'owner_echo';
  to: string;
  raw: unknown;
}

export interface Pricing {
  billable?: boolean;
  pricing_model?: string;
  category?: string;
  type?: string;
  subtype?: string;
}

export interface StatusEvent {
  kind: 'status';
  wamid: string;
  status: string; // sent | delivered | read | played | failed
  recipient: string;
  timestamp: Date;
  pricing?: Pricing;
  /** Meta's conversation object (free entry point ad chats only, since Graph v24). */
  conversation?: { expiresAt?: Date; originType?: string };
  errors?: unknown[];
  raw: unknown;
}

export interface HistoryMessage extends MessageContent {
  from: string;
  to?: string;
}

export interface HistoryEvent {
  kind: 'history';
  phase?: number;
  chunkOrder?: number;
  progress?: number;
  threads: { customer: string; messages: HistoryMessage[] }[];
}

export interface HistoryDeclinedEvent {
  kind: 'history_error';
  errors: unknown[];
}

export interface PassthroughEvent {
  kind: 'app_state_sync' | 'account_update' | 'unknown';
  field: string;
  raw: unknown;
}

export type InboundEvent =
  | CustomerMessageEvent
  | OwnerEchoEvent
  | StatusEvent
  | HistoryEvent
  | HistoryDeclinedEvent
  | ContactSyncEvent
  | PassthroughEvent;
