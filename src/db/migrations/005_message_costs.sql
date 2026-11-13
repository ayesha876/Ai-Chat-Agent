-- Phase 7: message costs (Meta per-message pricing) and free tier alerts.
-- One row per priced message, keyed by wamid, written from status webhooks. Kept apart from
-- `messages` so pricing is never lost when a status arrives before the message row is stored,
-- and so owner messages sent from the Business app are counted too.
CREATE TABLE IF NOT EXISTS message_costs (
  wamid            TEXT PRIMARY KEY,
  conversation_id  BIGINT REFERENCES conversations(id) ON DELETE SET NULL,
  recipient        TEXT NOT NULL,
  billable         BOOLEAN NOT NULL,
  pricing_model    TEXT,
  category         TEXT NOT NULL,                        -- service, marketing, utility, referral_conversion, ...
  type             TEXT NOT NULL,                        -- regular (billed), free_customer_service, free_entry_point, ...
  subtype          TEXT,
  priced_at        TIMESTAMPTZ NOT NULL,                 -- Meta timestamp of the first status carrying pricing
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_costs_priced_idx ON message_costs (priced_at);

-- One owner alert per month per free tier threshold (e.g. 800 and 1000 service messages).
CREATE TABLE IF NOT EXISTS cost_alerts (
  period     TEXT NOT NULL,                              -- 'YYYY-MM' in admin.timezone
  threshold  INTEGER NOT NULL,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (period, threshold)
);
