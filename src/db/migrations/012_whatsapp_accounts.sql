-- WhatsApp Business Accounts connected through Embedded Signup on the admin page.
-- About the phone number, not a business: no business_id (like bot_settings).
-- The access token is stored encrypted (AES-256-GCM, key derived from the app secret), never in plain text.
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id               BIGSERIAL PRIMARY KEY,
  waba_id          TEXT NOT NULL UNIQUE CHECK (waba_id ~ '^[0-9]{1,30}$'),
  phone_number_id  TEXT CHECK (phone_number_id ~ '^[0-9]{1,30}$'),
  access_token_enc TEXT NOT NULL,
  feature_type     TEXT NOT NULL DEFAULT '',
  subscribed       BOOLEAN NOT NULL DEFAULT false,
  connected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Server-side access only: RLS on, no policies for anon or authenticated users.
ALTER TABLE whatsapp_accounts ENABLE ROW LEVEL SECURITY;
