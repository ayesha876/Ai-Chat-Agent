-- Phase 5: owner admin commands.

-- Global bot switches. Exactly one row (id is always true).
CREATE TABLE IF NOT EXISTS bot_settings (
  id          BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  ai_paused   BOOLEAN NOT NULL DEFAULT false,   -- "pause": no AI replies in any chat
  paused_at   TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO bot_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

-- Every admin command, keyed by wamid: a Meta retry of the same message never runs it twice.
CREATE TABLE IF NOT EXISTS admin_commands (
  wamid       TEXT PRIMARY KEY,
  text        TEXT NOT NULL,
  command     TEXT NOT NULL,                    -- parsed kind: ai, take, status, ..., unknown
  reply       TEXT,                             -- confirmation sent back to the owner
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_commands_created_idx ON admin_commands (created_at DESC);
