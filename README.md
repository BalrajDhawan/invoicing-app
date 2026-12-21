# Parchi: GST invoicing for small businesses

Create a GST invoice in under a minute, send it on WhatsApp, let the customer pay from a link, and see "Paid" only
when the payment gateway confirms it. A case study for **Case 2: the invoicing app** (month-end bursts, asynchronous
PDFs, idempotent creates, payments never recorded twice).

## 1. Live demo

**https://parchi-6no0.onrender.com** · log in as **demo@parchi.test / password123** (a GST-registered Pune provision
store with two months of invoices), or **free@parchi.test / password123** (an unregistered tailoring shop on the Free
plan, issuing Bills of Supply), or sign up as a new business.

> Free hosting tier: the first request after a quiet spell can take **about 50 seconds** while the instance wakes up.
> Payments use a clearly labelled **mock payment gateway** (no real money). All business names, GSTINs and phone
> numbers in the demo data are fictitious.

## 2. Walkthrough

**Loom walkthrough: coming soon**

![Walkthrough: create, share on WhatsApp, customer pays, Paid, PDF](docs/demo/walkthrough.gif)

Signup → create an invoice (new inter-state customer added inline, IGST) → tap WhatsApp (marks it sent) → customer
page → pay through the mock gateway → "Paid" → download the PDF. Full-size recording:
[docs/demo/walkthrough.webm](docs/demo/walkthrough.webm); screenshots in [docs/demo/](docs/demo/).

## 3. The five directives

| Directive | How it is met | Where |
|---|---|---|
| 1. Creating an invoice is never blocked by a slow PDF or a background failure | One Postgres transaction (invoice, lines, gapless number, outbox row) returns 201; PDFs, email and reminders run later in the worker; the Download PDF button waits with "Preparing PDF…" | `packages/core/src/invoices.ts`, `apps/worker/`; `tests/invoices.test.ts`, `e2e/round2.spec.ts` |
| 2. Create and send in under 60 seconds | One screen, saved customers and items with inline create, live GST totals, autosaved drafts, WhatsApp-first sharing; time from opening the form to the first share is recorded per invoice | `apps/web/app/app/invoices/new/`; `e2e/app.spec.ts`, `docs/demo/timings.json` |
| 3. A free user never loses access | The plan limit gates only creating; list, PDF, public page and CSV export always work, including after a downgrade | `packages/core/src/invoices.ts`; `tests/plans.test.ts`, `tests/api.test.ts` |
| 4. "Paid" only when payment is confirmed | Only a signature-verified webhook or reconciliation against the gateway can mark an invoice "Paid"; each gateway payment is counted once. **Cash or UPI paid outside the gateway** is recorded by the owner as a separate status, "Received (recorded by owner)", never shown as "Paid" and counted apart | `packages/core/src/payments.ts`, `settlement.ts`; `tests/payments.test.ts`, `tests/gst-and-receipts.test.ts`; [TRADEOFFS §0](docs/TRADEOFFS.md) |
| 5. 30 days' notice for price or limit changes | A plan change for existing users is rejected unless it takes effect 30+ days later; a notice is stored and sent to every affected business | `packages/core/src/plans.ts`; `tests/plans.test.ts` |

GST: a business with a GSTIN issues Tax Invoices (CGST+SGST or IGST); without one it issues **Bills of Supply** with
no GST ([TRADEOFFS §3d](docs/TRADEOFFS.md)).

## 4. Load results

500 invoices created at once while the app stays usable and no payment is recorded twice (`npm run load:demo`,
latest run, from [docs/load-results/latest.json](docs/load-results/latest.json)):

| Measure | Result |
|---|---|
| Invoices | 500 created at once (480 for one business, 20 for four others) + 60 concurrent duplicate retries, all 201, 500 gapless numbers |
| Concurrency | all 500 requests in flight together, plus 4 readers polling the list and dashboard every 50 ms |
| Create latency, p50 / p95 | small businesses 235 / 274 ms; the business sending 480 at once 5.2 / 6.0 s (queued on its gapless counter) |
| List latency during the burst, p95 | 50.5 ms, 0 errors (4.5 ms before the burst) |
| Duplicate webhooks sent vs payments recorded | 2,960 deliveries (duplicated, shuffled, replayed) for 220 unique payments → 220 recorded, none twice (20 via reconciliation) |
| PDF queue drain time | 19.9 s for 500 PDFs |
| Max PDF latency | 13.7 s (target 30 s) |
| Machine | 4 vCPU development VM, 16 GB, everything on one box; **not the hosted app**. The k6 script for production scale (`load/k6/month-end.js`) is included but has not been run against production. |

![Terminal recording of npm run load:demo](docs/demo/load-demo.svg)

Method and every check: [docs/LOAD_TEST.md](docs/LOAD_TEST.md). Recording: [docs/demo/load-demo.cast](docs/demo/load-demo.cast).

## 5. Known gaps

The Razorpay adapter has not been run against Razorpay (no keys); k6 has not been run at production scale; the free
hosting tier sleeps, has one instance and an ephemeral disk; credit notes are full-value only; e-invoicing (IRN) and the
composition scheme are not built. Full list and how everything was verified: **[docs/VERIFICATION.md](docs/VERIFICATION.md)**.

## How I built this

I (Balraj) designed this and reviewed it; **Claude Code (Opus)** wrote the implementation from that design.

Decided before any code was written:

- **Stack:** Next.js (App Router) web app, Fastify API, Postgres with plain SQL, TypeScript monorepo.
- **PDFs with a library (pdfkit), not headless Chrome.** I had previously designed a Puppeteer-in-Lambda PDF service.
  At 2,500 invoices a minute, Chrome would need 60+ concurrent renders of roughly 400 MB each; a library renders in
  milliseconds per page on a worker thread. Measured here: pdfkit takes about 80–100 ms per invoice; a warm Chromium
  page renders this simple invoice in about 50 ms but holds about 600 MB, so the choice rests on memory and operations
  more than on speed ([SCALING](docs/SCALING.md)).
- **Queue:** Postgres `FOR UPDATE SKIP LOCKED` for the build, SQS in production.
- **Outbox + idempotency keys** so creating an invoice is one transaction and retries never duplicate.
- **"Paid" only from a verified webhook** (or reconciliation against the gateway).

Reviewed by an independent AI review session and by my own manual testing of the live app. Concrete changes that
came out of review:

- Payment currency and order checks (a non-INR payment is stored as a mismatch, not applied); refunds and disputes.
- A captured payment could be lost if the app crashed between creating a gateway order and saving it; orders are now
  saved first and unmatched webhooks are retried instead of dropped. Reconciliation catches up after long outages.
- Drafts were saved but could not be reopened; they can now be resumed from home and the new-invoice page.
- A misleading "Sent · created and sent in 7s" label appeared before anything was shared; "sent" now means shared.
- Memory on the free tier (about 500 MB of 512): compiled server code and a standalone Next.js server, now about 240 MiB at peak.
- A silent "Create invoice" click when a new customer was typed but not saved; now there is always a message and focus.
- Download PDF opened raw JSON while the PDF was being re-rendered; it now waits and downloads.
- GST: a business without a GSTIN now issues a Bill of Supply with no GST.
- Also: the onboarding sample customer used up a real GST invoice number, invoice dates were not validated, admin
  routes were reachable on the public URL, cash/UPI payments had no place to go, and the GST rate list was out of date.

## Run it

**Docker (one command):**

```bash
docker compose up --build
```

Open http://localhost:3000 and log in as demo@parchi.test / password123. Compose runs Postgres, the web app + API, and
the worker (outbox relay, PDF threads, notifications, scheduler).

**Without Docker** (Node 22+, Postgres 16 running locally):

```bash
npm install
```

```bash
createdb invoicing && createdb invoicing_test
```

```bash
npm run dev
```

`npm run dev` creates `.env` from `.env.example` if needed and starts the API (:4000, applies migrations), the worker
and the web app (:3000). Sample data:

```bash
npm run seed
```

**Checks:**

```bash
npm run lint && npm run typecheck && npm test
```

```bash
npm run build && npm run test:e2e
```

```bash
npm run load:demo
```

The load demo uses the API at `API_URL` or starts the API and worker itself.

## Hosting

`render.yaml` is a Render Blueprint that deploys the `main` branch on every push: one Docker web service (Next.js +
API + an in-process worker loop; PDFs still render on a worker thread) and a free Postgres. In production mode the app
refuses to start with default secrets or non-Secure cookies, and admin and metrics routes are not exposed on the
public URL. `.github/workflows/keep-warm.yml` pings `/health` every 10 minutes during the review window to reduce cold
starts (GitHub may delay scheduled runs). Production layout, deploys, backups and costs: [docs/INFRA.md](docs/INFRA.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md): high-level design, create / payment / scheduled flows, data model, API list, observability
- [Scaling](docs/SCALING.md): today vs 12-month numbers, PDF library vs Chrome, fairness, Postgres, storage, autoscaling
- [Infrastructure](docs/INFRA.md): AWS layout, deploys, backups and DR, financial-year-end runbook, cost model, hosting limits
- [Product](docs/PRODUCT.md): activation, revenue, the under-60-seconds flow and how it is measured
- [Trade-offs](docs/TRADEOFFS.md): every directive that constrained a choice (cash/UPI first), GST document types, the Devanagari PDF result
- [Assumptions](docs/ASSUMPTIONS.md), [ADRs](docs/adr/), [Load test](docs/LOAD_TEST.md), [Verification and known gaps](docs/VERIFICATION.md)

## Repository map

```
apps/
  api/        Fastify API: routes/ (auth, app, public, webhooks, mock-gateway, admin, ops), per-tenant create limiter
  worker/     Outbox relay, job runner (PDF thread pool + other slots), scheduler, worker /metrics
  web/        Next.js app: /app (home, invoices, create, settings), /i/[token] customer page, mock checkout
packages/
  shared/     Types, zod schemas, money (paise), GST tax math, FY invoice numbers, pdfkit template + Noto fonts
  core/       DB pools, SQL migrations, create transaction, outbox, job queue, payments, plans, storage, gateways, metrics
scripts/      seed, load-demo, demo-video, pdf-devanagari-check, chrome-pdf-bench, memory-smoke, build-server, launchers
tests/        vitest suites (real Postgres)
e2e/          Playwright end-to-end tests
load/k6/      production-scale k6 script
docs/         architecture, scaling, infra, product, trade-offs, assumptions, ADRs, load test, verification, demo assets
```
