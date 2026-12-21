-- ============================================================
-- Review fixes
-- ============================================================

-- M1: create our payment_orders row BEFORE calling the gateway, so a crash between the two
-- never leaves a gateway order we do not know about. gateway_order_id is filled in afterwards.
ALTER TABLE payment_orders ALTER COLUMN gateway_order_id DROP NOT NULL;
ALTER TABLE payment_orders DROP CONSTRAINT payment_orders_status_check;
ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_status_check
  CHECK (status IN ('creating','created','paid','expired','failed'));

-- M3: currency / mismatch handling and refunds.
ALTER TABLE payments ADD COLUMN currency text NOT NULL DEFAULT 'INR';
ALTER TABLE payments ADD COLUMN status text NOT NULL DEFAULT 'captured'
  CHECK (status IN ('captured','mismatch'));
ALTER TABLE payments ADD COLUMN mismatch_reason text;
ALTER TABLE payments ADD COLUMN refunded_paise bigint NOT NULL DEFAULT 0;

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  gateway text NOT NULL,
  gateway_refund_id text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  source text NOT NULL CHECK (source IN ('webhook','reconciliation')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_refund_id)
);

CREATE TABLE payment_disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway text NOT NULL,
  gateway_dispute_id text NOT NULL,
  gateway_payment_id text NOT NULL,
  amount_paise bigint,
  status text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_dispute_id)
);

-- M2: reconciliation watermark; only advances when a run succeeds.
CREATE TABLE reconciliation_state (
  gateway text PRIMARY KEY,
  reconciled_until timestamptz NOT NULL,
  last_success_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- M5: cancellation via credit note (own gapless series in invoice_counters with fy 'CN-2026-27').
CREATE TABLE credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  invoice_id uuid NOT NULL UNIQUE REFERENCES invoices(id),
  fy text NOT NULL,
  seq int NOT NULL,
  number text NOT NULL CHECK (char_length(number) <= 16),
  reason text NOT NULL,
  total_paise bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, fy, seq),
  UNIQUE (business_id, number)
);
ALTER TABLE invoices ADD COLUMN cancelled_at timestamptz;

-- M7: time-to-send from a monotonic client duration (clamped) + server clocks only.
ALTER TABLE invoices ADD COLUMN form_ms int CHECK (form_ms IS NULL OR form_ms BETWEEN 0 AND 1800000);

-- m5: notifications are recorded as pending, then marked sent/failed after the provider call.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_status_check;
ALTER TABLE notifications ADD COLUMN attempts int NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN last_error text;
ALTER TABLE notifications ADD COLUMN sent_at timestamptz;

-- m9: wider immutability; no deletes of issued invoices or their lines.
CREATE OR REPLACE FUNCTION invoices_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'issued invoices cannot be deleted; cancel with a credit note';
  END IF;
  IF NEW.number <> OLD.number OR NEW.fy <> OLD.fy OR NEW.seq <> OLD.seq
     OR NEW.business_id <> OLD.business_id OR NEW.customer_id <> OLD.customer_id
     OR NEW.issue_date <> OLD.issue_date OR NEW.due_date IS DISTINCT FROM OLD.due_date
     OR NEW.supply_type <> OLD.supply_type
     OR NEW.subtotal_paise <> OLD.subtotal_paise OR NEW.cgst_paise <> OLD.cgst_paise
     OR NEW.sgst_paise <> OLD.sgst_paise OR NEW.igst_paise <> OLD.igst_paise
     OR NEW.total_paise <> OLD.total_paise
     OR NEW.customer_snapshot <> OLD.customer_snapshot OR NEW.business_snapshot <> OLD.business_snapshot
     OR NEW.notes IS DISTINCT FROM OLD.notes THEN
    RAISE EXCEPTION 'issued invoices are immutable; issue a credit note instead';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER invoices_immutable ON invoices;
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION invoices_immutable();

CREATE OR REPLACE FUNCTION invoice_lines_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'invoice lines are immutable';
END $$ LANGUAGE plpgsql;
DROP TRIGGER invoice_lines_immutable ON invoice_lines;
CREATE TRIGGER invoice_lines_immutable BEFORE UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_lines_immutable();

-- M5: onboarding samples are flagged and can never be invoiced.
ALTER TABLE customers ADD COLUMN is_sample boolean NOT NULL DEFAULT false;
ALTER TABLE items ADD COLUMN is_sample boolean NOT NULL DEFAULT false;
-- Old signups' "Sample Customer" rows (fake phone number) are flagged retroactively.
UPDATE customers SET is_sample = true WHERE name = 'Sample Customer' AND phone = '9999999999';

-- M6: drafts expire (cleanup job) and are listed by recency.
CREATE INDEX IF NOT EXISTS drafts_updated ON invoice_drafts (updated_at);

-- MOCK gateway: refunds in the gateway's own books (for refund webhooks and refund reconciliation).
CREATE TABLE mock_gateway.refunds (
  id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES mock_gateway.payments(id),
  amount_paise bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
