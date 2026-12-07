-- Phase 5B: who the bot answers. Three small tables, each keyed (and indexed) by phone number.

-- Contacts saved on the owner's phone, kept in sync from Meta's smb_app_state_sync webhook
-- (coexistence). The bot never answers a saved contact unless they came from an ad.
CREATE TABLE IF NOT EXISTS saved_contacts (
  wa_id       TEXT PRIMARY KEY,                 -- digits with country code
  name        TEXT,
  synced_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One verdict per number, decided once and never re-run (no repeated classifier calls).
CREATE TABLE IF NOT EXISTS number_audience (
  wa_id       TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('customer', 'personal', 'supplier', 'courier')),
  decided_by  TEXT NOT NULL CHECK (decided_by IN ('ad', 'keyword', 'classifier', 'existing_chat', 'fallback', 'owner')),
  detail      TEXT,                             -- matched keyword, classifier label, ...
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Numbers the bot must never answer. Written by "ignore"/"unignore" (rows are kept with
-- ignored=false on unignore, so the rules.yaml seed list never re-ignores them on restart).
CREATE TABLE IF NOT EXISTS ignored_numbers (
  wa_id       TEXT PRIMARY KEY,
  ignored     BOOLEAN NOT NULL DEFAULT true,
  source      TEXT NOT NULL CHECK (source IN ('seed', 'command')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
