-- Printing P6: the owner gets an alert for every completed order.
-- owner_alerted_at NULL = the owner was not told yet; the alert is repeated until it goes out.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS owner_alerted_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS alert_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS next_alert_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Orders from before this update do not send an alert.
UPDATE orders SET owner_alerted_at = created_at WHERE owner_alerted_at IS NULL;

CREATE INDEX IF NOT EXISTS orders_alert_idx ON orders (next_alert_at) WHERE owner_alerted_at IS NULL;

-- The owner is told once about an order the customer did not finish. Old drafts do not send a notice.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS draft_notified_at TIMESTAMPTZ;
UPDATE conversations SET draft_notified_at = now() WHERE order_draft IS NOT NULL;
