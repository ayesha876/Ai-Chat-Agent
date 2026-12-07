-- Printing P3: what the AI remembers about a chat beyond its last messages.

-- Inputs of the latest price quotes (never prices: those are calculated again when needed).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS quotes JSONB;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS quotes_updated_at TIMESTAMPTZ;
-- Short summary of the messages up to and including messages.id = summary_until_id.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS summary_until_id BIGINT;
