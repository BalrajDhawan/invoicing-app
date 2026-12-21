# Status

_Last updated: 2026-12-21. Branch: `claude/charming-shannon-ma4ovc`._

## Done
- **Backend core** (`packages/core`, `apps/api`): Postgres schema + forward-only migrator; `POST /invoices` with
  `Idempotency-Key` (same key + same body → original, different body → 409) in one transaction with lines, outbox,
  plan-limit counter and the gapless per-business FY counter (`INV/26-27/000123`, 16 chars); immutable issued invoices
  (DB trigger); send with public signed link + WhatsApp link + email (log adapter); PDF download (202 while preparing);
  CSV export; drafts; customers/items autocomplete; cookie sessions; tenant scoping; per-tenant create limiter;
  separate read pool.
- **Payments:** `PaymentGateway` interface, **mock gateway** (own books, Razorpay webhook format + HMAC signature,
  duplicate / out-of-order / dropped deliveries, list-payments API), Razorpay adapter skeleton, webhook handler with
  `UNIQUE(gateway, event_id)` and `UNIQUE(gateway, gateway_payment_id)`, partial payments, overpayment flag,
  reconciliation.
- **Plans:** versioned prices/limits, free limit gates create only, downgrade keeps reads, 30-day notice rule + notices.
- **Worker** (`apps/worker`): outbox relay, Postgres job queue (SKIP LOCKED, leases + reaper, backoff, dead-letter,
  dedupe, 2 priorities, per-tenant fairness), PDF thread pool (pdfkit + Noto fonts, deterministic keys,
  create-if-absent storage), notifications, reminders, reconciliation, plan notice fan-out, cleanup, `/metrics`.
- **Web** (`apps/web`): landing, signup/login, dashboard, invoice list (filters, search, keyset pagination), create &
  send flow (autocomplete + inline create, live GST totals, autosaved drafts, idempotent retries, sticky mobile action
  bar), invoice detail (share, PDF polling, payments), settings (business, plan, export, time-to-send), public invoice
  page with Pay + "confirming" state, mock checkout page. Loading, empty and error states throughout.
- **Tests:** 44 vitest tests, all passing (`npm test`).
- **Load demo:** `npm run load:demo` — all 14 checks pass; results in `docs/LOAD_TEST.md` and `docs/load-results/latest.json`.
- **Demo:** Playwright walkthrough video + screenshots + timings in `docs/demo/` (`npm run demo:video`); desktop shots.
- **Docs:** README, ARCHITECTURE, SCALING, INFRA, PRODUCT, TRADEOFFS (incl. Devanagari result), ASSUMPTIONS, LOAD_TEST, 4 ADRs.
- **Hosting files:** Dockerfile (one image, roles via `APP_ROLE`), `docker-compose.yml`, `render.yaml`, launchers.
- **Docker verified in this environment:** `docker compose up` from a clean volume: db, app and worker healthy, seed
  loaded, login and dashboard work, the worker container rendered all 636 seeded PDFs, a mock payment flowed through to
  `paid`. Note: because this sandbox sits behind a TLS-inspecting proxy, the image was built with
  `docker build --network host --secret id=npm_ca,...` and compose was then run with `--no-build`. A plain
  `docker compose up --build` on a normal machine was not run here.

## In progress
- Nothing.

## Next (if there were more time)
- Run the Razorpay adapter against Razorpay test keys; add Checkout.js on the public page.
- Credit notes (own gapless series), cash/offline payments as an explicit owner action.
- Real email/WhatsApp adapters; activation nudges; multi-user.
- Async bulk import path; per-business edge rate limits.

## Known gaps
- **Not deployed.** Render blueprint and Dockerfile are ready; the deploy is left to Balraj (per the brief).
- **Razorpay adapter is a skeleton**, never called against Razorpay. All payment testing uses the mock gateway.
- **k6 production-scale script not run** (no staging environment); no k6 numbers are claimed.
- **S3/R2 storage adapter implemented but not exercised** (local disk used everywhere).
- **Devanagari:** shaping correct for the tested sample; mixed-script lines have a small baseline offset; other Indic
  scripts untested; the Chrome fallback is documented, not built.
- **Zero downtime** cannot be demonstrated on the free tier; only the design and runbook exist.
- **Load numbers are from a shared 4 vCPU VM** with everything on one box; they vary between runs (see LOAD_TEST.md).
- The public "Pay" flow and checkout reuse an open gateway order; order expiry is not implemented.
- No CSRF token (relies on SameSite=Lax + JSON-only mutations); no edge rate limiting in the build.
- Seed data marks historical invoices "sent" directly (not through the send endpoint).
