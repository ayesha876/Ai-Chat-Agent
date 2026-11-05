-- Phase 3: debounced reply jobs (one pending reply per chat) and the order draft being collected.

-- One row per conversation that is waiting for (or generating) an AI reply.
-- Every new customer message bumps `generation` and pushes `due_at` back (debounce),
-- capped at first_message_at + max wait. A reply generated for an older generation is
-- never sent: the newest one covers all messages of the turn.
CREATE TABLE IF NOT EXISTS reply_jobs (
  conversation_id     BIGINT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  first_message_at    TIMESTAMPTZ NOT NULL,                -- first customer message of this burst
  due_at              TIMESTAMPTZ NOT NULL,                -- when the worker may start the reply
  last_wamid          TEXT NOT NULL,                       -- newest customer message (read receipt target)
  generation          INTEGER NOT NULL DEFAULT 1,          -- bumped on every new customer message
  claimed_at          TIMESTAMPTZ,                         -- set while a worker is generating the reply
  claimed_generation  INTEGER,                             -- generation the worker is answering
  attempts            INTEGER NOT NULL DEFAULT 0,          -- failed processing attempts (crash/DB errors)
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reply_jobs_due_idx ON reply_jobs (due_at);

-- Order fields collected so far in this chat (name, phone, city, address, quantity, product).
-- Cleared when the order is completed; ignored once older than order.draft_expiry_hours.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS order_draft JSONB;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS order_draft_updated_at TIMESTAMPTZ;
