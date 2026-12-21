# Architecture

Rule for the whole design: **the synchronous path is Edge → API → Postgres and nothing else.** PDF rendering,
messaging, payment reconciliation, reminders and analytics are asynchronous, driven by a transactional outbox.

## High-level design (production)

```mermaid
flowchart LR
  subgraph Clients
    OWNER[Shop owner<br/>web app, mobile-first]
    CUST[Customer<br/>public invoice page]
  end

  subgraph Edge
    CDN[CloudFront CDN<br/>static assets, TLS]
    WAF[WAF + rate limits<br/>per IP, per business]
  end

  subgraph App["Stateless app tier (ECS Fargate, autoscaled)"]
    WEB[Next.js web<br/>SSR public page]
    API[Fastify API<br/>auth, invoices, payments, webhooks]
  end

  subgraph Data
    PG[(Postgres primary<br/>Multi-AZ)]
    PGR[(Read replica<br/>lists, dashboard, export)]
    REDIS[(Redis / ElastiCache<br/>prod only: sessions cache,<br/>rate-limit counters)]
    S3[(Object storage S3/R2<br/>tenant/invoice/vN.pdf)]
  end

  subgraph Async["Async tier (scales on queue depth, near zero off month-end)"]
    RELAY[Outbox relay]
    Q[[Job queue<br/>SQS: interactive + bulk<br/>build: Postgres jobs table]]
    SCHED[Scheduler<br/>reminders, reconciliation,<br/>notices, cleanup]
    PDFW[PDF workers<br/>pdfkit in worker threads]
    NOTIFY[Notify workers]
    RECON[Reconciliation worker]
  end

  subgraph External
    GW[Payment gateway<br/>Razorpay / MOCK in build]
    MSG[Messaging providers<br/>SES email, WhatsApp BSP]
  end

  OBS[Observability<br/>structured logs, metrics, traces,<br/>alerts: queue age, webhook failures]

  OWNER --> CDN --> WAF --> WEB
  CUST --> CDN
  WEB -- "/api/* rewrite" --> API
  API --> PG
  API --> PGR
  API -.-> REDIS
  API -- "PDF download (signed URL in prod)" --> S3
  PG -- "outbox rows (same txn)" --> RELAY --> Q
  SCHED --> Q
  Q --> PDFW --> S3
  PDFW --> PG
  Q --> NOTIFY --> MSG
  Q --> RECON --> GW
  RECON --> PG
  GW -- "signed webhooks" --> WAF
  CUST -- "checkout" --> GW
  PG --> PGR
  App -.-> OBS
  Async -.-> OBS
```

What is built in this repository: web, API, Postgres (one instance, separate read pool), outbox relay, Postgres-backed
job queue, scheduler, PDF workers (threads), notify workers (log adapter), reconciliation, local-disk storage (S3/R2
adapter implemented, not exercised), mock gateway. Not built: CDN/WAF, Redis, read replica, real messaging providers,
Razorpay end to end. See [INFRA.md](INFRA.md) for the production layout.

### Packages

| Path | What it is |
|---|---|
| `packages/shared` | Types, zod schemas (shared by web and API), money (paise), GST tax math, FY numbering, pdfkit template + Noto fonts |
| `packages/core` | Server-side domain: DB pools, migrations, create transaction, outbox, job queue, payments, plans, storage, gateways, metrics |
| `apps/api` | Fastify HTTP layer: auth, app routes, public routes, webhooks, mock gateway server, admin, `/health`, `/metrics` |
| `apps/worker` | Outbox relay, job runner (PDF thread pool + other slots), scheduler |
| `apps/web` | Next.js App Router UI |

`packages/core` is an addition to the brief's layout so the API and worker share one implementation of the money and
payment rules ([ADR 0001](adr/0001-monorepo-and-core-package.md)).

## Flow 1: create and send an invoice

```mermaid
sequenceDiagram
  autonumber
  participant U as Owner (web)
  participant A as API
  participant P as Postgres
  participant R as Outbox relay
  participant Q as Job queue
  participant W as PDF worker (thread)
  participant S as Storage

  U->>A: POST /invoices (Idempotency-Key, body)
  Note over A: per-tenant limiter (max 3 in flight per business)
  A->>P: BEGIN
  A->>P: INSERT idempotency_keys ON CONFLICT DO NOTHING
  alt key exists, same body hash
    A->>P: SELECT invoice_id → return original (201, Idempotent-Replayed: true)
  else key exists, different body
    A-->>U: 409 idempotency_key_reused
  end
  A->>P: read business, customer (scoped by business_id), plan
  A->>P: INSERT invoice_lines (FK deferred), outbox(invoice.created)
  A->>P: UPSERT usage_counters (+1) → 402 if over the free limit
  A->>P: UPSERT invoice_counters (business, FY) RETURNING last_seq  ← row lock, gapless
  A->>P: INSERT invoices (number INV/26-27/000123, snapshots, totals)
  A->>P: COMMIT
  A-->>U: 201 invoice (pdfStatus: pending)
  U->>A: POST /invoices/:id/send {startedAt}
  A->>P: status issued→sent, outbox(invoice.sent), event invoice_sent(createToSendMs)
  A-->>U: public link + wa.me link
  R->>P: SELECT outbox FOR UPDATE SKIP LOCKED
  R->>Q: enqueue pdf.render (interactive, dedupe pdf:id:v1) + post-create job
  W->>Q: claim (SKIP LOCKED, lease, tenant cap)
  W->>P: load immutable snapshot
  W->>W: render in worker thread (~80 ms)
  W->>S: putIfAbsent(tenant/invoice/v1.pdf)
  W->>P: pdf_status = ready
  U->>A: GET /invoices/:id (polling) → Download PDF
```

## Flow 2: payment

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer
  participant WEB as Public page /i/:token
  participant A as API
  participant G as Gateway (mock or Razorpay)
  participant P as Postgres
  participant RC as Reconciliation (every 5 min)

  C->>WEB: open signed link (HTML, no PDF needed)
  C->>A: POST /public/invoices/:token/checkout
  A->>G: create order (amount due, notes: invoiceId)
  A->>P: INSERT payment_orders
  A-->>C: checkout URL
  C->>G: pay (full or part)
  G-->>C: redirect back → "Confirming your payment…" (polls status)
  par webhooks may be duplicated and out of order
    G->>A: POST /webhooks/:gateway (X-Razorpay-Signature, X-Razorpay-Event-Id)
    A->>A: verify HMAC-SHA256 over raw body (401 if bad)
    A->>P: BEGIN; INSERT payment_events ON CONFLICT (gateway,event_id) DO NOTHING
    alt duplicate event
      A-->>G: 200 duplicate_event
    else payment.captured / order.paid
      A->>P: SELECT invoice FOR UPDATE
      A->>P: INSERT payments ON CONFLICT (gateway,gateway_payment_id) DO NOTHING
      A->>P: amount_paid += amount; status partially_paid | paid; outbox(payment.recorded)
      A->>P: COMMIT
    else payment.authorized / failed
      A->>P: store event only (never marks paid)
    end
  end
  RC->>G: list payments (from, to)
  RC->>P: same recordCapturedPayment() per captured payment → recovers lost webhooks, never double counts
```

Invoice state machine: `draft` (separate unnumbered table) → `issued` (created, "Not sent") → `sent` (owner shared
it) → `partially_paid` → `paid` (gateway-confirmed) or `received` (covered by owner-recorded cash/UPI/bank receipts,
shown as "Received (recorded by owner)", never "Paid"); one rule computes it (`packages/core/src/settlement.ts`); `overdue` is derived (due date passed and not fully paid); `void` = cancelled with a
credit note (only when nothing was paid). Only `recordCapturedPayment` moves an invoice up to `partially_paid`/`paid`,
and only `recordRefund` (refunds, lost disputes) moves it back down. Issued invoices are immutable: a DB trigger blocks
UPDATE of identity, date and tax columns, and DELETE.

Payment edge cases: an order is stored (status `creating`) **before** the gateway call and its id is sent in the order
notes; a payment whose order id we never stored is matched by those signed notes; an unmatched payment or refund gets a
**503 without consuming the event**, so the gateway retries. Wrong currency / mismatched notes / cancelled invoice →
stored as `mismatch`, not applied, alert. Reconciliation runs from a watermark that only advances on success.

## Flow 3: scheduled jobs

```mermaid
flowchart TB
  T[Every worker: scheduler tick every 5 s] --> CL{"Claim task run<br/>UPDATE scheduler_runs<br/>WHERE last_run_at &lt; now() - interval"}
  CL -- won --> TASKS
  CL -- lost --> SKIP[skip: another worker ran it]
  subgraph TASKS[Tasks]
    A1[reap_leases 10 s: running jobs past lease → queued / dead]
    A2[pdf_safety_net 30 s: pending PDFs older than 60 s → re-enqueue, deduped]
    A3[reconcile_payments 5 min: gateway list payments, last 2 h window]
    A4[payment_reminders 1 h: Pro invoices due in 2 days / today / +3 / +7 → notify.reminder, deduped]
    A5[plan_notice_safety_net 10 min: unsent 30-day notices → plan.notice_fanout]
    A6[cleanup 1 h: idempotency keys > 30 days, done jobs > 7 days, published outbox, expired sessions]
  end
  TASKS --> Q[[Job queue: bulk priority]]
```

In production the tick is an EventBridge schedule triggering one task (or the same leader-election pattern), and
FY rollover needs no job: the counter key is `(business_id, fy)` computed from the invoice date in IST.

## Data model

```mermaid
erDiagram
  plans ||--o{ plan_versions : "versioned prices/limits (effective_at)"
  plans ||--o{ businesses : "plan_code"
  businesses ||--o{ users : has
  users ||--o{ sessions : has
  businesses ||--o{ customers : has
  businesses ||--o{ items : has
  businesses ||--o{ invoice_counters : "per FY, gapless"
  businesses ||--o{ usage_counters : "per month, plan limit"
  businesses ||--o{ invoice_drafts : autosave
  businesses ||--o{ invoices : issues
  customers ||--o{ invoices : billed
  invoices ||--|{ invoice_lines : contains
  invoices ||--o{ payment_orders : "checkout"
  payment_orders ||--o{ payments : "captured payments"
  invoices ||--o{ payments : "amount_paid = sum"
  invoices ||--o{ owner_receipts : "cash/UPI/bank recorded by owner"
  businesses ||--o{ idempotency_keys : "UNIQUE(business_id, key)"
  plan_versions ||--o{ plan_change_notices : "30-day notices"
  businesses ||--o{ plan_change_notices : notified

  invoices {
    uuid id PK
    uuid business_id FK
    text fy
    int seq "UNIQUE(business_id, fy, seq)"
    text number "<=16 chars, UNIQUE(business_id, number)"
    text status "issued|sent|partially_paid|paid|void"
    jsonb business_snapshot
    jsonb customer_snapshot
    bigint total_paise
    bigint amount_paid_paise
    text pdf_status "pending|ready|failed"
    int pdf_version
    text pdf_key "tenant/invoice/vN.pdf"
  }
  payments {
    uuid id PK
    text gateway_payment_id "UNIQUE(gateway, gateway_payment_id)"
    bigint amount_paise
    text source "webhook|reconciliation"
    bool overpaid
  }
  payment_events {
    text event_id "UNIQUE(gateway, event_id)"
    text event_type
    jsonb payload
    text result
  }
  outbox {
    bigint id PK
    text topic
    uuid aggregate_id
    timestamptz published_at
  }
  jobs {
    bigint id PK
    text kind
    uuid business_id
    smallint priority "0 interactive, 10 bulk"
    text status "queued|running|done|dead"
    timestamptz locked_until "lease"
    text dedupe_key "unique while active"
  }
```

Also: `events` (activation analytics; once-per-business events deduped by a partial unique index), `notifications`
(every message sent, `dedupe_key` unique so a retried job never sends twice), `scheduler_runs`, and the separate
`mock_gateway` schema (the mock gateway's own orders and payments). Full DDL: `packages/core/src/migrations/`.

## API

All app routes need the session cookie and are scoped by the session's `business_id`. The browser calls them under
`/api/*` (Next.js rewrite).

| Method & path | Purpose |
|---|---|
| `POST /auth/signup` | Create business + user + two sample items, set session cookie |
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | Session |
| `PATCH /business` | Business details, GST defaults, prefix, UPI |
| `GET /plan`, `POST /plan` | Effective plan, usage, upcoming changes; demo plan switch |
| `GET /customers?q=`, `POST /customers` | Autocomplete and inline create |
| `GET /items?q=`, `POST /items` | Autocomplete and inline create |
| `GET/PUT/DELETE /drafts/:id`, `GET /drafts` | Autosaved unnumbered drafts |
| `POST /invoices` | Create (requires `Idempotency-Key`); 201, 402 over limit, 409 key reuse with different body |
| `GET /invoices?status=&q=&before=&limit=` | List (keyset pagination), from the read pool |
| `GET /invoices/:id` | Detail with lines and payments |
| `POST /invoices/:id/send` | Mark sent, return public + WhatsApp links, queue email; records time-to-send |
| `GET /invoices/:id/pdf` | PDF (202 while preparing), never plan-gated |
| `POST /invoices/:id/pdf/retry` | Retry a failed PDF |
| `POST /invoices/:id/cancel` | Cancel with a credit note (own gapless series); 409 if any payment was received |
| `POST /invoices/:id/receipts` | Record cash / UPI / bank money received outside the gateway (audited; never "Paid") |
| `PATCH /customers/:id` | Update a customer's email / phone (e.g. to send an invoice by email) |
| `GET /invoices/export.csv` | Export, always available |
| `GET /dashboard`, `GET /activation` | Dashboard numbers; this business's activation events |
| `GET /public/invoices/:token` | Public invoice data (signed token) |
| `GET /public/invoices/:token/status`, `/pdf` | Status poll after paying; PDF |
| `POST /public/invoices/:token/checkout` | Create gateway order for the amount due |
| `POST /webhooks/mock`, `POST /webhooks/razorpay` | Signed gateway webhooks |
| `POST /mock-gateway/v1/orders`, `GET …/orders/:id`, `POST …/orders/:id/pay`, `GET …/payments`, `POST …/payments/:id/refund`, `GET …/refunds` | **Mock gateway** (test only; mounted only when `PAYMENT_GATEWAY=mock`; server-to-server calls need its API key) |
| `POST /admin/plans/:code/versions` | Schedule a price/limit change (422 unless ≥ 30 days' notice) |
| `POST /admin/reconcile`, `POST /admin/jobs/requeue`, `POST /admin/businesses/:id/plan` | Operator tools (internal network only) |
| `GET /health`, `GET /metrics`, `GET /ops/queue` | Health (public), Prometheus metrics and queue status (internal only) |

## Observability (built)

- Structured JSON logs (pino) with service name; invoice send logs `createToSendMs`.
- `GET /metrics` on the API and on the worker (port 9464, `WORKER_METRICS_PORT`) (Prometheus): `invoice_create_seconds`, `http_request_seconds{route,status}`, `pdf_render_seconds`,
  `pdf_ready_seconds` (created → stored), `queue_depth{kind}`, `queue_oldest_job_seconds{kind}`, `queue_dead_jobs{kind}`,
  `payment_webhooks_total{gateway,result}` (incl. `bad_signature`), `payment_anomalies_total{kind}` (unknown_order,
  unknown_payment, mismatch, dispute — alert on any), `jobs_total{kind,outcome}`, Node process metrics.
- Alerts to set in production: oldest PDF job > 20 s, dead jobs > 0, webhook `bad_signature` or 5xx rate,
  reconciliation recording > 0 payments (means webhooks were missed), create p95 > 500 ms, replica lag.
