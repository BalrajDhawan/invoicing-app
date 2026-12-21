-- ============================================================
-- Plans: versioned so price/limit changes can be scheduled with notice.
-- ============================================================
CREATE TABLE plans (
  code text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE plan_versions (
  id bigserial PRIMARY KEY,
  plan_code text NOT NULL REFERENCES plans(code),
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  monthly_invoice_limit int CHECK (monthly_invoice_limit IS NULL OR monthly_invoice_limit > 0), -- NULL = unlimited
  features jsonb NOT NULL DEFAULT '{}',
  effective_at timestamptz NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_code, effective_at)
);

-- ============================================================
-- Tenants and auth
-- ============================================================
CREATE TABLE businesses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  gstin text,
  state_code text NOT NULL,
  address text,
  phone text,
  invoice_prefix text NOT NULL DEFAULT 'INV',
  default_gst_rate_bp int NOT NULL DEFAULT 1800,
  default_due_days int NOT NULL DEFAULT 15,
  upi_id text,
  plan_code text NOT NULL DEFAULT 'free' REFERENCES plans(code),
  onboarded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id text PRIMARY KEY,               -- sha256(token); the raw token only lives in the cookie
  user_id uuid NOT NULL REFERENCES users(id),
  business_id uuid NOT NULL REFERENCES businesses(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- ============================================================
-- Customers and saved items (autocomplete)
-- ============================================================
CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  phone text,
  email text,
  gstin text,
  state_code text,
  address text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customers_by_business ON customers (business_id, lower(name) text_pattern_ops);

CREATE TABLE items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  name text NOT NULL,
  hsn text,
  unit_price_paise bigint NOT NULL,
  gst_rate_bp int NOT NULL,
  unit text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX items_by_business ON items (business_id, lower(name) text_pattern_ops);

-- ============================================================
-- Invoices
-- ============================================================
-- Gapless per-business, per-financial-year sequence. The row is locked by
-- UPDATE ... RETURNING inside the create transaction; a rollback releases the
-- number, so no gaps.
CREATE TABLE invoice_counters (
  business_id uuid NOT NULL REFERENCES businesses(id),
  fy text NOT NULL,                  -- '2026-27'
  last_seq int NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, fy)
);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  fy text NOT NULL,
  seq int NOT NULL,
  number text NOT NULL CHECK (char_length(number) <= 16),
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','sent','partially_paid','paid','void')),
  issue_date date NOT NULL,
  due_date date,
  supply_type text NOT NULL CHECK (supply_type IN ('intra','inter')),
  -- Snapshots: issued invoices are immutable even if the customer or business is edited later.
  business_snapshot jsonb NOT NULL,
  customer_snapshot jsonb NOT NULL,
  subtotal_paise bigint NOT NULL,
  cgst_paise bigint NOT NULL,
  sgst_paise bigint NOT NULL,
  igst_paise bigint NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise >= 0),
  amount_paid_paise bigint NOT NULL DEFAULT 0,
  notes text,
  show_branding boolean NOT NULL DEFAULT true,
  pdf_status text NOT NULL DEFAULT 'pending' CHECK (pdf_status IN ('pending','ready','failed')),
  pdf_version int NOT NULL DEFAULT 1,
  pdf_key text,
  pdf_ready_at timestamptz,
  pdf_render_ms int,
  pdf_error text,
  started_at timestamptz,            -- when the user opened the create form (client clock, for time-to-send)
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  paid_at timestamptz,
  UNIQUE (business_id, fy, seq),
  UNIQUE (business_id, number)
);
CREATE INDEX invoices_by_business_created ON invoices (business_id, created_at DESC);
CREATE INDEX invoices_by_business_status ON invoices (business_id, status);
CREATE INDEX invoices_unpaid_due ON invoices (due_date) WHERE status IN ('sent','partially_paid');
CREATE INDEX invoices_pdf_pending ON invoices (created_at) WHERE pdf_status <> 'ready';

CREATE TABLE invoice_lines (
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  business_id uuid NOT NULL,
  position int NOT NULL,
  item_id uuid,
  description text NOT NULL,
  hsn text,
  quantity numeric(12,3) NOT NULL,
  unit_price_paise bigint NOT NULL,
  gst_rate_bp int NOT NULL,
  taxable_paise bigint NOT NULL,
  cgst_paise bigint NOT NULL,
  sgst_paise bigint NOT NULL,
  igst_paise bigint NOT NULL,
  total_paise bigint NOT NULL,
  PRIMARY KEY (invoice_id, position)
);

-- Issued invoices are immutable: block UPDATE of money/identity columns.
CREATE FUNCTION invoices_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.number <> OLD.number OR NEW.total_paise <> OLD.total_paise OR NEW.subtotal_paise <> OLD.subtotal_paise
     OR NEW.customer_snapshot <> OLD.customer_snapshot OR NEW.business_snapshot <> OLD.business_snapshot
     OR NEW.issue_date <> OLD.issue_date OR NEW.business_id <> OLD.business_id THEN
    RAISE EXCEPTION 'issued invoices are immutable; issue a credit note instead';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoices_immutable BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION invoices_immutable();

CREATE FUNCTION invoice_lines_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'invoice lines are immutable';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_lines_immutable BEFORE UPDATE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_lines_immutable();

-- Idempotency for POST /invoices. Same key + same body hash -> original invoice; different body -> 409.
CREATE TABLE idempotency_keys (
  business_id uuid NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  invoice_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);

-- Autosaved, unnumbered drafts. A draft becomes an invoice (and gets a number) only on create.
CREATE TABLE invoice_drafts (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses(id),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drafts_by_business ON invoice_drafts (business_id, updated_at DESC);

-- Monthly create counter for plan limits (same transaction as the invoice insert).
CREATE TABLE usage_counters (
  business_id uuid NOT NULL REFERENCES businesses(id),
  period text NOT NULL,              -- 'YYYY-MM' (IST)
  invoices_created int NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, period)
);

-- ============================================================
-- Transactional outbox + job queue
-- ============================================================
CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  business_id uuid,
  topic text NOT NULL,
  aggregate_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  business_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  priority smallint NOT NULL DEFAULT 10,          -- 0 = interactive, 10 = bulk
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 8,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE UNIQUE INDEX jobs_dedupe_active ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running');
CREATE INDEX jobs_ready ON jobs (priority, run_at, id) WHERE status = 'queued';
CREATE INDEX jobs_running_by_tenant ON jobs (business_id, kind) WHERE status = 'running';
CREATE INDEX jobs_lease ON jobs (locked_until) WHERE status = 'running';
CREATE INDEX jobs_finished ON jobs (finished_at) WHERE status IN ('done','dead');

CREATE TABLE scheduler_runs (
  name text PRIMARY KEY,
  last_run_at timestamptz NOT NULL
);

-- ============================================================
-- Payments
-- ============================================================
CREATE TABLE payment_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  gateway text NOT NULL,
  gateway_order_id text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_order_id)
);
CREATE INDEX payment_orders_open ON payment_orders (created_at) WHERE status = 'created';
CREATE INDEX payment_orders_by_invoice ON payment_orders (invoice_id);

-- Every webhook delivery we accept. UNIQUE(event_id) makes redelivery a no-op.
CREATE TABLE payment_events (
  id bigserial PRIMARY KEY,
  gateway text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  result text,
  UNIQUE (gateway, event_id)
);

-- One row per captured gateway payment. UNIQUE(gateway_payment_id) means a payment can never be recorded twice,
-- whether it arrives by webhook, duplicate webhook, or reconciliation.
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  order_id uuid REFERENCES payment_orders(id),
  gateway text NOT NULL,
  gateway_payment_id text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  method text,
  source text NOT NULL CHECK (source IN ('webhook','reconciliation')),
  overpaid boolean NOT NULL DEFAULT false,
  captured_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_payment_id)
);
CREATE INDEX payments_by_invoice ON payments (invoice_id);

-- ============================================================
-- Notifications, analytics, plan notices
-- ============================================================
CREATE TABLE notifications (
  id bigserial PRIMARY KEY,
  business_id uuid,
  invoice_id uuid,
  channel text NOT NULL,             -- email | whatsapp | sms
  template text NOT NULL,
  recipient text,
  status text NOT NULL,              -- sent | skipped | failed
  provider_ref text,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  id bigserial PRIMARY KEY,
  business_id uuid,
  user_id uuid,
  name text NOT NULL,
  props jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_by_name ON events (name, created_at);
CREATE UNIQUE INDEX events_once_per_business ON events (business_id, name)
  WHERE name IN ('signup','first_invoice_created','third_invoice_in_week_one');

CREATE TABLE plan_change_notices (
  id bigserial PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses(id),
  plan_version_id bigint NOT NULL REFERENCES plan_versions(id),
  effective_at timestamptz NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, plan_version_id)
);
CREATE INDEX plan_notices_unsent ON plan_change_notices (plan_version_id) WHERE sent_at IS NULL;

-- ============================================================
-- MOCK payment gateway's own data. Simulates the external gateway's store so that
-- reconciliation has something independent to compare against. Not used with Razorpay.
-- ============================================================
CREATE SCHEMA mock_gateway;
CREATE TABLE mock_gateway.orders (
  id text PRIMARY KEY,
  amount_paise bigint NOT NULL,
  receipt text,
  notes jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'created',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mock_gateway.payments (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES mock_gateway.orders(id),
  amount_paise bigint NOT NULL,
  status text NOT NULL,              -- captured | failed
  method text NOT NULL DEFAULT 'upi',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mock_payments_by_order ON mock_gateway.payments (order_id);

-- ============================================================
-- Seed plans. Effective from the epoch so they apply to everyone.
-- ============================================================
INSERT INTO plans (code, name) VALUES ('free', 'Free'), ('pro', 'Pro');
INSERT INTO plan_versions (plan_code, price_paise, monthly_invoice_limit, features, effective_at, note) VALUES
  ('free', 0, 20, '{"branding": true, "reminders": false, "users": 1}', '1970-01-01', 'launch'),
  ('pro', 49900, NULL, '{"branding": false, "reminders": true, "users": 5}', '1970-01-01', 'launch');
