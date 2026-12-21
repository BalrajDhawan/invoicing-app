# Verification and known gaps

What has been checked, how to repeat it, and what is not done. Numbers come from the files they cite; nothing here is
typed in by hand from memory.

## Automated checks

| Check | Command | Result |
|---|---|---|
| Typecheck (API, worker, shared, web) | `npm run typecheck` | passes |
| Lint (ESLint + typescript-eslint + React hooks, zero warnings) | `npm run lint` | passes |
| Unit and integration tests, real Postgres | `npm test` | **70 tests pass** |
| End-to-end tests, Playwright (mobile + desktop), incl. axe | `npm run build` then `npm run test:e2e` | **19 tests pass** |
| Load demo on a fresh database | `npm run load:demo` | **17 / 17 checks pass** |
| CI on every push and pull request (`.github/workflows/ci.yml`) | GitHub Actions | typecheck, lint, vitest, build, Playwright, Docker build: green |

What the unit and integration tests cover (`tests/`): idempotent create under concurrency (20 requests, one key);
gapless numbering with forced rollbacks after the number was taken; invoice date rules; Tax Invoice vs Bill of Supply;
GSTIN check digit; duplicate, shuffled and concurrent webhooks; unknown orders retried instead of dropped and matched
by signed notes; wrong-currency payments stored as mismatches; refunds and lost disputes; reconciliation catching up
after a long outage; owner-recorded cash/UPI/bank receipts never becoming "Paid"; the home-screen split between
"to collect" and "not sent yet"; credit-note cancellation; free-plan limit gates creating but not reading; 30-day notice
rule; production configuration refusing default secrets; login throttling; queue fairness, leases, retries and
dead-lettering; storage create-if-absent; signed public links; tenant isolation; the tenant purge function.

What the end-to-end tests cover (`e2e/`): signup → create (with validation errors and focus) → share marks sent →
customer pays through the mock gateway → paid; an unsaved inline customer blocks create with a visible message; drafts
resume from home and the new-invoice page, and are labelled by customer, item or amount; free-plan limit message;
cancel with a credit note; Download PDF after the stored file was deleted ("Preparing PDF…", re-rendered, downloaded,
never raw JSON) on the owner and public pages; Bill of Supply without GSTIN and Tax Invoice after adding one; owner
recorded UPI payment shown as "Received (recorded by owner)" and counted separately; live quantity/price validation
and the large-amount confirmation; home "To collect" excludes never-sent invoices; unique page titles; axe finds no
serious or critical issues on nine screens.

## Load demo (latest run)

From `docs/load-results/latest.json` (full table and method in [LOAD_TEST.md](LOAD_TEST.md); terminal recording in
`docs/demo/load-demo.cast` / `load-demo.svg`). Machine: 4 vCPU development VM (Intel Xeon 2.3 GHz, 16 GB RAM) running
the API, worker, Postgres and the load generator together. This is not the hosted app.

| Measure | Result |
|---|---|
| Invoices created at once | 500 (480 for one business, 20 across four others) + 60 concurrent duplicate retries; all 201 |
| Create latency, four small businesses during the burst | p50 235 ms, p95 274 ms |
| Create latency, the business sending 480 at once | p50 5.2 s, p95 6.0 s (queued on its gapless counter) |
| Same 480 creates without webhooks or readers | 2.3 s in total (211 creates/s) |
| List and dashboard latency during the burst | p50 8.3 ms, p95 50.5 ms, 0 errors (before the burst: p95 4.5 ms) |
| Webhook deliveries vs payments recorded | 2,960 deliveries (1,480 duplicated and shuffled + 1,480 replays) for 220 unique payments → 220 recorded, none twice |
| Payments recovered by reconciliation (webhook dropped on purpose) | 20 of 20 |
| PDF queue drained (500 PDFs) | 19.9 s after the burst started |
| PDF latency, created → stored | p50 6.2 s, p95 13.0 s, max 13.7 s (target 30 s) |
| PDF latency for the four small businesses | max 1.45 s |

Across runs on this VM the numbers vary (for example, max PDF latency between about 10 and 14 s); all runs passed
every check.

## Other checks

- **Docker:** `docker compose up --build` from a clean volume: db, app and worker healthy, seed loaded, the worker
  rendered every seeded PDF, admin routes not reachable on the public port. CI builds the image on every push.
- **Memory on a 512 MB instance:** the production image with the Render settings under `docker run -m 512m` peaked at
  241 MiB during a 300-invoice burst while about 600 PDFs rendered; no out-of-memory kill (`scripts/memory-smoke.mts`).
- **Devanagari in PDFs:** rendered and inspected at 300 dpi (`npm run pdf:check`, `docs/pdf-check/`).
- **pdfkit vs headless Chromium:** `npx tsx scripts/chrome-pdf-bench.ts` (`docs/load-results/pdf-bench.json`).
- **Hosted demo** (https://parchi-6no0.onrender.com, Render free tier): `/api/health` returns ok with the database up,
  and signup lands on the new-invoice page.

## Known gaps

- **Payments:** the Razorpay adapter has not been run against Razorpay (no keys); all payment testing uses the mock
  gateway, which follows Razorpay's payload format and signature scheme. Owner-recorded receipts cannot yet be
  edited or removed. Partial credit notes, debit notes and the GST composition scheme are not built. E-invoicing
  (IRN) and digital signatures are not built.
- **Scale:** the k6 production-scale script (`load/k6/month-end.js`) has not been run; there is no staging
  environment. The S3/R2 storage adapter is implemented but not exercised. The Postgres job queue is the build's
  stand-in for SQS.
- **Hosting:** the free tier sleeps when idle (about 50 s to wake), has one small instance and an ephemeral disk
  (PDFs are re-rendered on demand after a restart). Zero downtime cannot be shown on it.
- **Security:** composite tenant foreign keys are not used (tenant scoping is enforced in every query and tested);
  signup reveals whether an email is registered; there is no CSRF token (SameSite=Lax cookies and JSON-only mutations).
- **PDF:** Devanagari is correct for the tested sample; mixed-script lines have a small baseline offset and other
  Indic scripts are untested.
- **Numbers** come from a shared 4 vCPU VM and vary between runs.
