-- Printing P5: daily AI limits and the message rate limit.

-- One row per reply, classification or summary: how many AI calls it took and their tokens.
CREATE TABLE IF NOT EXISTS llm_usage (
  id               BIGSERIAL PRIMARY KEY,
  conversation_id  BIGINT REFERENCES conversations(id) ON DELETE SET NULL,
  business_id      TEXT CHECK (business_id IN ('wood', 'printing')),   -- NULL = chat not routed yet
  calls            INTEGER NOT NULL,
  tokens           INTEGER NOT NULL,                                   -- prompt (cached or not) + output
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_usage_created_idx ON llm_usage (created_at);
ALTER TABLE llm_usage ENABLE ROW LEVEL SECURITY;

-- Arrived above the rate limit: stored, but never given to the AI.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS over_limit BOOLEAN NOT NULL DEFAULT false;
