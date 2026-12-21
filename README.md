# Parchi: GST invoicing for small businesses (case study)

A working invoicing app for Indian small businesses: create a GST invoice in under a minute, send it on WhatsApp,
let the customer pay from a link, and see "Paid" only when the payment gateway confirms it. Built for **Case 2: the
invoicing app** — month-end bursts, asynchronous PDFs, idempotent creates, payments that are never recorded twice.

- **Backend:** Fastify + Postgres (plain SQL), transactional outbox, Postgres job queue, PDF workers on threads
- **Frontend:** Next.js (App Router), mobile-first, Tailwind
- **Infra plan:** AWS (CloudFront/WAF, ECS Fargate, RDS Multi-AZ + replica, SQS, S3) — see [docs/INFRA.md](docs/INFRA.md)

> The payment gateway in this build is a **mock** (no Razorpay keys were available). It follows Razorpay's webhook
> format and signature scheme and can duplicate, reorder and drop webhooks on purpose. See [docs/TRADEOFFS.md](docs/TRADEOFFS.md#4-mock-payment-gateway-instead-of-razorpay).

## Live demo

**https://parchi-6no0.onrender.com** (Render free tier, deployed from this branch with `render.yaml`).

- The free instance **sleeps when idle**: the first request after a while can take **about 50 seconds** while it wakes up. After that it responds normally.
- Payments use the **mock payment gateway** (clearly labelled test checkout, no real money). Pay from an invoice's customer link to see "Paid" appear after the signed webhook arrives.
- Sign up as a new business, or log in to the demo tenant seeded on first start (`SEED_ON_START=true` in `render.yaml`): **demo@parchi.test / password123**.
- One small instance runs the web app, the API and the worker together, and its disk is ephemeral (stored PDFs are re-rendered on demand after a restart). Production would run these as separate services (see [docs/INFRA.md](docs/INFRA.md)).

## Demo

- **Walkthrough video** (Playwright, mobile viewport, ~0.6 MB webm): [docs/demo/walkthrough.webm](docs/demo/walkthrough.webm)
  — signup → create an invoice (new customer with a Hindi name added inline, inter-state IGST) → tap WhatsApp (marks
  it sent) → public invoice page → pay via the mock gateway → "Paid" → PDF download.
- **Screenshots:** [docs/demo/](docs/demo/) (`01-signup.png` … `11-dashboard.png`, plus `desktop-*.png`). Timings in [docs/demo/timings.json](docs/demo/timings.json): the scripted run from opening the form to tapping WhatsApp took about 3.5 s with 45 ms per keystroke. That is a machine, not a person; how real users are measured is in [docs/PRODUCT.md](docs/PRODUCT.md#the-under-60-seconds-flow-and-how-it-is-measured).
- **PDF with Devanagari and ₹:** [docs/pdf-check/sample.pdf](docs/pdf-check/sample.pdf), render [sample-1.png](docs/pdf-check/sample-1.png).
- **Load demo results:** [docs/LOAD_TEST.md](docs/LOAD_TEST.md) — 500 invoices created at once, app stays usable, no payment recorded twice.

| Create (mobile) | Share | Customer page | Paid |
|---|---|---|---|
| ![](docs/demo/03-new-invoice-filled.png) | ![](docs/demo/04-invoice-created-share.png) | ![](docs/demo/06-public-invoice.png) | ![](docs/demo/10-app-invoice-paid.png) |

![Desktop dashboard](docs/demo/desktop-dashboard.png)

## Run it

### One command with Docker

```bash
docker compose up --build
```

Open http://localhost:3000. Seed data is loaded on first start: log in as **demo@parchi.test / password123**
(a "big tenant" with 600 invoices), **free@parchi.test** (free plan, near its limit) or sign up as a new business.
Compose runs `db` (Postgres 16), `app` (Next.js + API) and `worker` (outbox relay, PDF threads, notifications, scheduler).

### Without Docker (local Postgres)

Requires Node 22+ and Postgres 16 running locally.

```bash
npm install
```

```bash
createdb invoicing && createdb invoicing_test
```

```bash
npm run dev
```

`npm run dev` copies `.env.example` to `.env` if missing, then starts the API (http://localhost:4000, runs migrations),
the worker and the web app (http://localhost:3000). Optional sample data:

```bash
npm run seed
```

### Tests

```bash
npm test
```

62 vitest tests against a real Postgres (`DATABASE_URL_TEST`, the schema is recreated on each run): idempotent create
under concurrency, gapless numbering under concurrency with forced rollbacks, invoice date rules, duplicate and
out-of-order webhooks, unknown orders retried instead of dropped, signed-notes recovery, currency mismatch, refunds and
lost disputes, reconciliation watermark after an outage, overpayment, credit-note cancel, free-plan limit gates create
but not read (service and HTTP), the 30-day notice rule, production config refusal, login throttling, tax math, FY
boundary, queue fairness / leases / dead-letter / SKIP LOCKED, storage create-if-absent, signed links, tenant isolation.

End-to-end (Playwright, mobile + desktop) against the compiled API and the standalone Next.js server:

```bash
npm run build
```

```bash
npm run test:e2e
```

Covers create with validation errors and focus, an unsaved inline customer blocking create with a message, share
marks sent, public pay through the mock gateway, resuming a draft, the free-plan limit message, cancel with a credit
note, and axe accessibility checks. Lint: `npm run lint` (ESLint + typescript-eslint + React hooks rules). CI
(`.github/workflows/ci.yml`) runs typecheck, lint, vitest, the build, the Playwright suite and a Docker build on
every pull request.

### Load demo

```bash
npm run load:demo
```

Fires 500 creates at once (with deliberate retries and conflicting retries) while readers poll the list and dashboard
and payment webhooks arrive duplicated and out of order. Asserts 500 invoices, 500 unique gapless numbers, payments
recorded == unique gateway payments, reconciliation recovers dropped webhooks, all PDFs under 30 s. Writes
[docs/LOAD_TEST.md](docs/LOAD_TEST.md) and [docs/load-results/](docs/load-results/). Starts the API and worker itself
if they are not running. The production-scale k6 script is [load/k6/month-end.js](load/k6/month-end.js) (not run here).

### Demo video

```bash
npm run demo:video
```

Needs the stack running (web on :3000). Writes the video, screenshots and timings to `docs/demo/`.

## Hosting (Render free tier)

`render.yaml` is a Blueprint for **one public URL**: a single Docker web service running Next.js + the API + the
worker loop in-process (`WORKER_IN_PROCESS=true`; PDFs still render on worker threads), plus Render free Postgres.

1. New → Blueprint → select this repo. Render creates `parchi-db` and the `parchi` web service.
2. After the first deploy, set `PUBLIC_BASE_URL` to the service URL (e.g. `https://parchi.onrender.com`) so share links
   point at it, and redeploy. Secrets (`SESSION_SECRET`, `PUBLIC_LINK_SECRET`, `ADMIN_TOKEN`,
   `MOCK_GATEWAY_WEBHOOK_SECRET`) are generated by Render.
3. Seed data (300 invoices for the demo tenant) loads on first start (`SEED_ON_START=true`).

Limits of the free tier, stated plainly: the service **sleeps when idle** (first request after a sleep takes tens of
seconds), it is one small instance, and its disk is ephemeral (stored PDFs vanish on restart and are re-rendered on
demand). Memory was checked with the production image under `docker run -m 512m` using these settings: peak 241 MiB
during a 300-invoice burst (see [docs/INFRA.md](docs/INFRA.md#memory-budget-single-service-hosting)). In production
mode the app refuses to start with default secrets or non-Secure cookies; admin and metrics routes are not exposed
on the public URL. Production runs web, API and workers as separate services with S3 storage. Zero downtime cannot be
demonstrated on this tier.

## Repository map

```
apps/
  api/        Fastify API: routes/ (auth, app, public, webhooks, mock-gateway, admin, ops), per-tenant create limiter
  worker/     Outbox relay, job runner (PDF thread pool + other slots), scheduler, worker /metrics
  web/        Next.js app: /app (dashboard, invoices, create, settings), /i/[token] public page, mock checkout
packages/
  shared/     Types, zod schemas, money (paise), GST tax math, FY invoice numbers, pdfkit template + Noto fonts
  core/       DB pools, SQL migrations, create transaction, outbox, job queue, payments, plans, storage, gateways, metrics
scripts/      seed, load-demo, demo-video, pdf-devanagari-check, chrome-pdf-bench, memory-smoke, build-server, launchers
tests/        vitest suites (real Postgres)
e2e/          Playwright end-to-end tests
load/k6/      production-scale k6 script
docs/         architecture, scaling, infra, product, trade-offs, assumptions, ADRs, load test, demo assets
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md): HLD, create / payment / scheduled flows, data model, API list, observability
- [Scaling](docs/SCALING.md): today vs 12-month numbers, PDF library vs Chrome, fairness, Postgres, storage, autoscaling
- [Infrastructure](docs/INFRA.md): AWS layout, deploys, backups/DR, financial-year-end runbook, cost model
- [Product](docs/PRODUCT.md): activation, revenue, the under-60-seconds flow and how it is measured
- [Trade-offs](docs/TRADEOFFS.md): every directive that constrained a choice, and the Devanagari PDF result
- [Assumptions](docs/ASSUMPTIONS.md), [ADRs](docs/adr/), [Load test](docs/LOAD_TEST.md), [Status](STATUS.md)
