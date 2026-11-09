-- Phase 6: completed orders (outbox for the order sheet).
-- A row is inserted in the SAME transaction that stores the AI's sent confirmation, so an
-- order can never be lost between "reply sent" and "order saved". The sheet writer appends
-- pending rows to the sheet and marks them written; failures are retried, then marked failed.
CREATE TABLE IF NOT EXISTS orders (
  id               BIGSERIAL PRIMARY KEY,
  conversation_id  BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  reply_wamid      TEXT UNIQUE,                          -- the confirmation message (one order per confirmation)
  name             TEXT,
  phone            TEXT,
  phone_source     TEXT,                                 -- customer | whatsapp
  city             TEXT,
  address          TEXT,
  product          TEXT,
  quantity         INTEGER,
  source           TEXT NOT NULL,                        -- entry source of the chat (fb, ig, meta_ad, tiktok, organic)
  ad_id            TEXT,                                 -- Click-to-WhatsApp ad id, if any
  handled_by       TEXT NOT NULL DEFAULT 'ai' CHECK (handled_by IN ('ai', 'owner')),
  sheet_status     TEXT NOT NULL DEFAULT 'pending' CHECK (sheet_status IN ('pending', 'written', 'failed')),
  sheet_attempts   INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  written_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_pending_idx ON orders (next_attempt_at) WHERE sheet_status = 'pending';
CREATE INDEX IF NOT EXISTS orders_created_idx ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS orders_conversation_idx ON orders (conversation_id, id DESC);
