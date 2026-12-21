# Status

_Last updated: 2026-12-21 (after the independent review). Branch: `claude/charming-shannon-ma4ovc`._

## Verification on the final code (all run in this environment)

| Check | Result |
|---|---|
| `npm run typecheck` | passes |
| `npm test` (vitest, real Postgres) | **62 / 62 pass** (was 44) |
| `npm run test:e2e` (Playwright, mobile + desktop, incl. axe) | **10 / 10 pass** |
| `npm run lint` (ESLint, zero warnings allowed) | passes |
| `npm run load:demo` on a fresh database | **17 / 17 checks pass** (was 14; read latency, small-tenant create latency and PDF fairness are now asserted) |
| Render deploy (free tier) | live at https://parchi-6no0.onrender.com (deployed from `7b03c36`) |
| GitHub Actions CI on the PR (typecheck, lint, vitest, build, Playwright, Docker build) | **both jobs green** on the first push of these changes |
| `docker compose up --build` from a clean volume | db, app, worker healthy; 600 seeded invoices; all 636 PDFs rendered by the worker; admin not reachable on the public port |
| Production image under `docker run -m 512m` with the Render settings | peak **241 MiB** during seed + 300-invoice burst + ~600 PDFs; no OOM |

Load demo, final run (4 vCPU / 16 GB VM, everything on one box; full table in [docs/LOAD_TEST.md](docs/LOAD_TEST.md)):
phase 0 (480 creates for one business, nothing else running) 2.34 s (205/s); main burst of 500 creates 5.92 s, all 201;
small businesses' create p50 247 ms / p95 263 ms; reads during the burst p50 7 ms / p95 44 ms, 0 errors; payments
recorded 220 == 220 unique gateway payments (20 via reconciliation); PDF queue
drained in 16.9 s, max PDF latency 11.1 s (target 30 s), small businesses' max PDF latency 1.36 s; render p50 83 ms.
Run twice back to back, each on a freshly created database: 17/17 both times.

## Review response

| Item | Status | What changed |
|---|---|---|
| **M1** captured payment could be lost | Fixed | `payment_orders` row (status `creating`) written before the gateway call, its id sent in notes/receipt; webhook/reconciliation match by signed `orderRef` / `invoiceId` notes; unmatched payment → **503, event not consumed**, gateway retries; `payment_anomalies_total` alert metric. Tests for all three paths. |
| **M2** fixed 2-hour reconciliation window | Fixed | `reconciliation_state` watermark advances only on success (15 min overlap), daily 7-day sweep, failed scheduled runs retry in 30 s. Test simulates a 6-hour outage. Seen working in compose (first run failed while the app booted, retried, succeeded). |
| **M3** no currency/amount checks, no refunds | Fixed | Non-INR or notes-mismatch or cancelled-invoice payments stored as `mismatch`, never applied, alerted. `refund.processed` and lost disputes reduce `amount_paid` via the same locked path (paid → partially paid / sent); refund before capture is retried. Mock gateway can refund and list refunds; reconciliation covers refunds. |
| **M4** invoice dates not validated | Fixed | Real calendar dates; current FY only; not in the future (+1 day); not before the previous invoice in the series (checked under the counter lock); due ≥ issue. All return 400. |
| **M5** onboarding used a real GST number | Fixed | No sample customer (only sample items); API rejects `is_sample` customers; cancel via credit note (`CN/26-27/000001`, own gapless series, invoice → `void`, only if unpaid); public page shows "cancelled". |
| **M6** drafts could not be reopened | Fixed | "Unsent drafts → Resume / Discard" on the new-invoice page and dashboard, draft id kept in the URL, offline restore from the device copy, expiry (30 d server / 7 d device). Also fixed an autosave bug found by the new e2e test (fast edits were not saved). |
| **M7** "sent" recorded before sharing; client clock | Fixed | Create leaves the invoice `issued` ("Not sent"); WhatsApp / Copy link / Email marks it sent. Time-to-send = monotonic client form duration (dropped if > 30 min) + server-clock create→first share. |
| **M8** dev secrets, public operator routes | Fixed | Production refuses default/short secrets and non-Secure cookies; Next rewrite excludes admin/metrics/ops; mock routes only with the mock gateway and its server-to-server endpoints need a key; timing-safe admin token. |
| **M9** Render memory risk | Fixed | Compiled API/worker (esbuild), Next `standalone`, prod-only deps, bash launcher, heap caps; measured 241 MiB peak under a 512 MB limit. |
| **M10** no frontend tests, no CI | Fixed | Playwright suite (create + validation + focus, share-marks-sent, public pay, resume draft, plan limit, cancel, axe) and GitHub Actions. |
| m1 bad input → 500 | Fixed | quantity ≥ 0.001 with ≤ 3 decimals, line cap ₹1,000 crore, cursor validated → 400. |
| m2 GSTIN vs state, HSN | Fixed | State must match the GSTIN prefix (derived if omitted); HSN/SAC input on every line. |
| m3 customer could pay twice | Fixed | Pay panel keeps polling and says "don't pay again" instead of showing Pay. |
| m4 queue robustness | Fixed / documented | Lease heartbeat, PDF render timeout + thread exit handling, `POST /admin/jobs/requeue`; fairness-count limits written into ADR 0002. |
| m5 notifications | Fixed | pending → sent / failed (failure retries); each explicit email send has its own dedupe key. |
| m6 notice edge cases | Fixed | Businesses joining a plan with a scheduled change get the notice when they join; feature changes count as changes. |
| m7 activation timing | Fixed | Uses the invoice's `created_at`. |
| m8 tenant isolation at DB level | Partly | Line `itemId`s must belong to the business (404 otherwise). Composite FKs not added. |
| m9 partial immutability | Fixed | Trigger covers tax, supply type, FY/seq, customer, due date, notes; DELETE blocked on invoices and lines. |
| m10 auth | Mostly | Login throttle (429 + Retry-After), equal timing for unknown emails, `trustProxy` limited to loopback by default. Signup still returns 409 for a registered email. |
| m11 migrations vs INFRA.md | Fixed | `RUN_MIGRATIONS` switch, `lock_timeout` per migration, INFRA.md describes both modes. |
| m12 compose | Fixed | Both services `build: .` with `pull_policy: build`; clean `up --build` verified. |
| m13 load demo assertions | Fixed | Three new asserted thresholds. The dropped-webhook check now asserts that the 20 dropped payments end up recorded via reconciliation, whether the script's call or the worker's scheduled retry got there first (fixes a 16/17 flake seen by the reviewer). |
| m14 accessibility / UX | Fixed | Text errors with `aria-describedby`, focus moves to the first error after render, progressbar label, footer contrast, h1 on public and checkout pages, no "Try again" on 404. axe: 0 serious/critical on 9 screens. |
| m15 docs | Fixed | 10-hour assumption stated; assumed "today" cost breakdown with a line-by-line bridge; Chrome vs pdfkit **measured** (see below); impact estimates and experiment sizing; IRN plan; signature block added to the PDF. |
| NITs | Fixed | Load demo stops its child process group; fresh-DB results; unused code removed; LIKE escaping; public page fetches once (`cache()`); Retry-After header; detail page stops polling once settled; deterministic sample item. |

**One claim in the original docs was wrong and is corrected:** the "library is ~25x faster than Chrome" statement.
A benchmark on this machine (`scripts/chrome-pdf-bench.ts`) shows a **warm** Chromium page renders this invoice in
~50 ms vs ~91 ms for pdfkit; the library's advantage is memory (Chromium tree ~600 MB PSS vs tens of MB per pdfkit
thread) and operations, not speed. SCALING.md, TRADEOFFS.md and ADR 0003 now say so.

## Fixes after deployment

- **Silent "Create invoice" with an unsaved inline customer** (found on the live app): if "+ Add new customer" was
  open but not saved, Create did nothing visible. Now an inline alert "Save this customer first to create the
  invoice" appears in the new-customer form, focus moves to "Save customer" (or to Name if it is empty) and is
  scrolled into view, and nothing typed is lost; the alert clears when the customer is saved or the form is cancelled.
  Generic guarantee: any blocked submit shows an error summary near the button listing every problem, each field
  shows its own message, focus goes to the first problem (or to the summary), and server refusals are focused too.
  After a blocked submit, fixed problems disappear as the user edits. Covered by two new Playwright tests.
- Lint added (`npm run lint`, ESLint flat config, run in CI); the 5 findings it raised were fixed (including the
  Devanagari script regex, now `\p{Script_Extensions=Devanagari}`, PDF output checked unchanged).

## Deployment
- **Deployed on Render free tier: https://parchi-6no0.onrender.com.** Deployed from commit `7b03c36` using the `render.yaml`
  Blueprint (free web service + free Postgres). `PUBLIC_BASE_URL` is set to that URL. Reported after deploy:
  `/api/health` returns ok with the database up, and signup works (lands on the new-invoice page). Deployed by
  Balraj; this sandbox cannot reach onrender.com, so these checks were not repeated from here.
- Free-tier limits: sleeps when idle (first request about 50 s), one small instance, ephemeral disk, mock payment gateway.

## Known gaps
- **Razorpay adapter not run against Razorpay** (no keys); all payment testing uses the mock gateway, which mimics
  Razorpay's payload format and signature scheme.
- **k6 production-scale script not run**; no k6 numbers are claimed.
- **S3/R2 storage adapter implemented but not exercised.**
- **Docker image build in this sandbox** needs host networking and a CA secret because of the sandbox's TLS proxy
  (a throwaway override file, not committed); CI builds the image with a plain `docker build` and passed.
- **Devanagari:** correct for the tested sample; small baseline offset in mixed-script lines; other Indic scripts untested.
- Composite tenant FKs, partial credit notes, e-invoicing (IRN), digital signatures, cash payments marked by the owner,
  gateway-order expiry and a CSRF token are not built.
- Zero downtime cannot be demonstrated on the free tier; only the design and runbook exist.
- Load numbers come from a shared 4 vCPU VM and vary between runs.
