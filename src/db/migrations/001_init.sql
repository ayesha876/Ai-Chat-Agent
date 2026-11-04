-- Phase 1 schema: conversations, messages, raw webhook log, audit event log.
-- Later phases add tables/columns in new numbered migration files.

CREATE TABLE IF NOT EXISTS conversations (
  id                         BIGSERIAL PRIMARY KEY,
  wa_id                      TEXT NOT NULL UNIQUE,          -- customer number, digits with country code
  customer_name              TEXT,
  mode                       TEXT NOT NULL DEFAULT 'ai' CHECK (mode IN ('ai', 'human')),
  mode_reason                TEXT,
  mode_changed_at            TIMESTAMPTZ,
  entry_source               TEXT NOT NULL DEFAULT 'organic'
                               CHECK (entry_source IN ('fb', 'ig', 'meta_ad', 'tiktok', 'organic')),
  referral                   JSONB,                         -- latest Click-to-WhatsApp referral object
  free_window_expires_at     TIMESTAMPTZ,                   -- Meta free entry point window
  service_window_expires_at  TIMESTAMPTZ,                   -- 24h customer service window
  last_customer_msg_at       TIMESTAMPTZ,
  last_owner_msg_at          TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id               BIGSERIAL PRIMARY KEY,
  conversation_id  BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  wamid            TEXT NOT NULL UNIQUE,                    -- Meta message id; UNIQUE = dedupe
  direction        TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  sender           TEXT NOT NULL CHECK (sender IN ('customer', 'ai', 'owner')),
  origin           TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'history')),
  type             TEXT NOT NULL,                           -- text, audio, image, video, ...
  body             TEXT,                                    -- text body or media caption
  media            JSONB,
  context_wamid    TEXT,                                    -- message this one replies to
  delivery_status  TEXT,                                    -- sent, delivered, read, played, failed
  pricing          JSONB,                                   -- pricing object from status webhook
  raw              JSONB,
  sent_at          TIMESTAMPTZ NOT NULL,                    -- Meta timestamp (or send time for outbound)
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_sent_idx ON messages (conversation_id, sent_at DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  id               BIGSERIAL PRIMARY KEY,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  fields           TEXT[] NOT NULL DEFAULT '{}',
  signature_valid  BOOLEAN NOT NULL,
  raw              JSONB,                                   -- NULL for rejected (unsigned) requests
  processed_at     TIMESTAMPTZ,
  error            TEXT
);
CREATE INDEX IF NOT EXISTS webhook_events_received_idx ON webhook_events (received_at DESC);

CREATE TABLE IF NOT EXISTS event_log (
  id               BIGSERIAL PRIMARY KEY,
  conversation_id  BIGINT REFERENCES conversations(id) ON DELETE SET NULL,
  kind             TEXT NOT NULL,
  data             JSONB NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS event_log_kind_created_idx ON event_log (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS event_log_conversation_idx ON event_log (conversation_id, created_at DESC);
