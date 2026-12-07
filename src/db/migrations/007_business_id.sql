-- Printing P1: two businesses on one WhatsApp number.
-- Additive only. Everything stored before this migration belongs to the wood business.

-- NULL = the chat is not routed to a business yet. Still one row per customer number.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS business_id TEXT CHECK (business_id IN ('wood', 'printing'));
-- When the "wooden items or printing?" question was sent (asked once per chat).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS business_asked_at TIMESTAMPTZ;
UPDATE conversations SET business_id = 'wood' WHERE business_id IS NULL;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS business_id TEXT CHECK (business_id IN ('wood', 'printing'));
UPDATE messages SET business_id = 'wood' WHERE business_id IS NULL;

-- Events without a chat (admin commands, sync, ...) stay NULL: they belong to the whole system.
ALTER TABLE event_log ADD COLUMN IF NOT EXISTS business_id TEXT CHECK (business_id IN ('wood', 'printing'));
UPDATE event_log SET business_id = 'wood' WHERE business_id IS NULL AND conversation_id IS NOT NULL;

ALTER TABLE message_costs ADD COLUMN IF NOT EXISTS business_id TEXT CHECK (business_id IN ('wood', 'printing'));
UPDATE message_costs SET business_id = 'wood' WHERE business_id IS NULL;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS business_id TEXT CHECK (business_id IN ('wood', 'printing'));
UPDATE orders SET business_id = 'wood' WHERE business_id IS NULL;
-- Printing orders (filled from phase P3).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS print_type TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS print_size TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS quoted_total NUMERIC(12, 2);

-- Row Level Security on every table, with no policies: Supabase's public (anon) key can read
-- nothing. The server connects as the table owner, which is not affected.
ALTER TABLE conversations     ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages          ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_log         ENABLE ROW LEVEL SECURITY;
ALTER TABLE reply_jobs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE bot_settings      ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_commands    ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders            ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_costs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_alerts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_contacts    ENABLE ROW LEVEL SECURITY;
ALTER TABLE number_audience   ENABLE ROW LEVEL SECURITY;
ALTER TABLE ignored_numbers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
