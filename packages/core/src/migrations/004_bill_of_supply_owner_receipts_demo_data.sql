-- ============================================================
-- GST: a business without a GSTIN is unregistered and issues a BILL OF SUPPLY (no GST charged).
-- ============================================================
ALTER TABLE invoices ADD COLUMN document_type text NOT NULL DEFAULT 'tax_invoice'
  CHECK (document_type IN ('tax_invoice','bill_of_supply'));

-- ============================================================
-- Payments the owner received outside the gateway (cash, UPI to their own VPA, bank transfer).
-- Kept separate from gateway payments: they never make an invoice "paid" (directive 4); an invoice fully
-- covered by them is "received" ("Received (recorded by owner)").
-- ============================================================
CREATE TABLE owner_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  method text NOT NULL CHECK (method IN ('cash','upi','bank')),
  received_on date NOT NULL,
  note text,
  recorded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX owner_receipts_by_invoice ON owner_receipts (invoice_id);
CREATE INDEX owner_receipts_by_business ON owner_receipts (business_id, received_on);
ALTER TABLE invoices ADD COLUMN amount_received_by_owner_paise bigint NOT NULL DEFAULT 0;
ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('issued','sent','partially_paid','received','paid','void'));

-- ============================================================
-- Tenant purge (reusable): removes a business and every row that belongs to it.
-- Stored PDFs are removed by a 'storage.purge_tenant' job (files live outside the database).
-- ============================================================
CREATE OR REPLACE FUNCTION purge_business(b uuid) RETURNS void AS $$
BEGIN
  ALTER TABLE invoices DISABLE TRIGGER invoices_immutable;
  ALTER TABLE invoice_lines DISABLE TRIGGER invoice_lines_immutable;
  DELETE FROM mock_gateway.refunds WHERE payment_id IN (
    SELECT p.id FROM mock_gateway.payments p JOIN mock_gateway.orders o ON o.id = p.order_id WHERE o.notes->>'businessId' = b::text);
  DELETE FROM mock_gateway.payments WHERE order_id IN (SELECT id FROM mock_gateway.orders WHERE notes->>'businessId' = b::text);
  DELETE FROM mock_gateway.orders WHERE notes->>'businessId' = b::text;
  DELETE FROM payment_events WHERE payload->'payload'->'payment'->'entity'->>'order_id' IN (
    SELECT gateway_order_id FROM payment_orders WHERE business_id = b);
  DELETE FROM refunds WHERE business_id = b;
  DELETE FROM payments WHERE business_id = b;
  DELETE FROM payment_orders WHERE business_id = b;
  DELETE FROM owner_receipts WHERE business_id = b;
  DELETE FROM credit_notes WHERE business_id = b;
  DELETE FROM invoice_lines WHERE business_id = b;
  DELETE FROM invoices WHERE business_id = b;
  DELETE FROM invoice_counters WHERE business_id = b;
  DELETE FROM usage_counters WHERE business_id = b;
  DELETE FROM idempotency_keys WHERE business_id = b;
  DELETE FROM invoice_drafts WHERE business_id = b;
  DELETE FROM customers WHERE business_id = b;
  DELETE FROM items WHERE business_id = b;
  DELETE FROM plan_change_notices WHERE business_id = b;
  DELETE FROM notifications WHERE business_id = b;
  DELETE FROM events WHERE business_id = b;
  DELETE FROM jobs WHERE business_id = b;
  DELETE FROM outbox WHERE business_id = b;
  DELETE FROM sessions WHERE business_id = b;
  DELETE FROM users WHERE business_id = b;
  DELETE FROM businesses WHERE id = b;
  ALTER TABLE invoices ENABLE TRIGGER invoices_immutable;
  ALTER TABLE invoice_lines ENABLE TRIGGER invoice_lines_immutable;
  INSERT INTO jobs (kind, payload, priority, dedupe_key)
  VALUES ('storage.purge_tenant', jsonb_build_object('businessId', b), 10, 'purge:' || b)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING;
END $$ LANGUAGE plpgsql;

-- ============================================================
-- One-time live-demo cleanup (idempotent: does nothing if the rows are already gone).
--  (a) the deployment smoke-test tenant;
--  (b) the old seed tenants; the seed (run right after migrations) recreates the demo shop with realistic data.
-- ============================================================
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT id FROM businesses WHERE name = 'Render Smoke Test'
    UNION
    SELECT business_id FROM users WHERE email IN ('demo@parchi.test','free@parchi.test','shop1@parchi.test','shop2@parchi.test','shop3@parchi.test')
  LOOP
    PERFORM purge_business(r.id);
  END LOOP;
END $$;
