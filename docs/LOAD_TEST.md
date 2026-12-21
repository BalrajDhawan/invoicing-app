# Load test

## What is tested

The case asks for "500 invoices created at once while the app stays usable and no payment is recorded twice".
`npm run load:demo` (`scripts/load-demo.ts`) does this against the real HTTP API with the worker running:

1. **Phase 0 (baseline):** 480 creates for one business with nothing else going on. This separates what the
   create path can do from what it does while sharing the machine with everything else.
2. **Main burst, all at once:**
   - 500 `POST /invoices` with `Idempotency-Key` headers: 480 for one big business (the hot-tenant worst case,
     all serialized on that business's gapless counter) and 4 x 5 for small businesses mixed into the burst.
   - 60 duplicate requests (same key, same body) fired at the same moment as their originals, 10 more after
     the burst, and 5 with the same key but a changed body (must get 409).
   - 4 readers polling `GET /invoices?limit=20` and `GET /dashboard` every 50 ms for the whole run ("app stays usable").
   - As soon as each of the first 180 big-tenant invoices is created: open checkout on the public link and pay
     through the mock gateway. 120 full payments (each webhook delivered 3 times, shuffled, concurrently),
     40 invoices paid in two concurrent part-payments (2 deliveries each, shuffled), 20 payments whose webhooks
     are never delivered. Every signed delivery is then replayed again, concurrently, straight at `/webhooks/mock`.
3. Wait until every PDF is stored, then run reconciliation twice against the mock gateway's "list payments" API.
4. Verify in the database (not from HTTP responses): invoice count, unique numbers, gapless sequence per business,
   payments recorded vs unique captured payments in the gateway's own books, no duplicate gateway payment ids,
   every invoice's `amount_paid` equals the sum of its payments and its status matches, all PDFs ready, max PDF latency.
5. **"App stays usable" is asserted, not just reported:** read p95 during the burst < 500 ms with zero errors,
   small businesses' create p95 < 2 s, and small businesses' max PDF latency < 10 s while the big one has a
   480-PDF backlog (fairness). The final run was on a freshly created database, so reconciliation "checked" counts
   only this run's 220 payments.

The script exits non-zero if any of its 17 checks fails. It writes `docs/load-results/latest.json` and rewrites the results
block below. Nothing in that block is edited by hand.

## How to run

```bash
npm run load:demo
```

It uses a running API at `API_URL` (default `http://localhost:4000`) or starts the API and worker itself.
Needs Postgres from `.env` (`DATABASE_URL`).

## How to read the numbers

- **Big-tenant create latency is queueing, not slowness.** All 480 creates for one business arrive in the same
  instant and must take that business's invoice counter one at a time (gapless numbering). The p50 is therefore
  roughly half the time it takes to drain that business's queue. The real per-business load is about 180
  invoices a month for the top 4,000 businesses, so 480 at once from one business is a deliberate worst case.
- **Small tenants are not blocked by the big one.** Their create latency and PDF latency during the same burst
  are reported separately. The per-tenant create limiter (API) and the per-tenant cap in the job queue (worker)
  are what keep these low.
- **Everything shares 4 vCPUs.** The API process also hosts the mock gateway, which signs and sends roughly
  3,000 webhook requests back to the same API during the burst, while 3 PDF threads use most of the CPU.
  During development, single-business create throughput ranged from about 70 to 120 creates/s in the mixed burst and
  200 to 590 creates/s with nothing else running, depending on what else was happening on the machine.
  Only the final run's JSON is committed.
- **PDF latency** is `pdf_ready_at - created_at` per invoice, measured in the database. "Drained" is the time
  from the start of the burst until the last of the 500 PDFs was stored.

## Production-scale test (not run here)

`load/k6/month-end.js` ramps creates to 42/s (2,500 a minute) for 10 minutes with a weighted tenant mix
(top tenants about 30x the long tail), 2% client retries checked for idempotent replay, and 60 reads/s, with thresholds
on p95/p99 create latency and error rate. It is meant for a staging environment sized like production
(see [INFRA.md](INFRA.md), the March load test in the financial-year-end runbook). It was not run as part of
this build, so no k6 numbers are reported.

## Results

<!-- RESULTS:START -->
### Latest run: 2026-12-21T10:28:37.168Z

Machine: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.30GHz), 15.7 GB RAM, linux 6.18.44-fc-v3140, Node v22.23.5.
Postgres 16 on the same machine. API, worker, Postgres and the load generator all share these 4 vCPUs.
Config: PDF threads 3, worker slots 8, API write pool 20, per-tenant create concurrency 3.

| Measure | Result |
|---|---|
| Phase 0: 480 creates for one business, nothing else running (no webhooks/readers) | 2281 ms (210.5 creates/s), latency p50 1302 ms, p95 2139 ms |
| Main burst: invoices created at once | 500 (big tenant 480, small tenants 4 x 5) + 60 concurrent duplicate retries |
| Burst wall time | 6271 ms (79.7 creates/s) |
| Create latency (client side) | p50 5128.5 ms, p95 6030.8 ms, max 6186.5 ms |
| Create latency, big tenant (480 creates queued for one business) | p50 5165.9 ms, p95 6043.2 ms |
| Create latency, small tenants during the same burst | p50 234.8 ms, p95 273.8 ms, max 283.5 ms |
| HTTP status of the 500 creates | {"201":500} |
| Read latency before burst (GET /invoices, /dashboard) | p50 2.1 ms, p95 4.5 ms |
| Read latency during burst (1245 requests, 4 readers) | p50 8.3 ms, p95 50.5 ms, max 153.1 ms, errors 0 |
| Webhook deliveries (incl. duplicates, shuffled) | 1480 from the mock gateway + 1480 extra replays |
| Payments recorded vs unique gateway payments | 220 vs 220 |
| Payment sources | reconciliation: 20, webhook: 200 |
| PDF queue drained (from burst start) | 19.87 s |
| PDF latency, created -> stored | p50 6.24 s, p95 13.03 s, max 13.68 s (target 30 s) |
| PDF latency, small tenants (fairness) | p50 0.81 s, max 1.45 s (big tenant max 13.68 s) |
| PDF render time per invoice (worker thread) | p50 100 ms, p95 171 ms |

Checks:

- PASS `invoicesCreated`: `{"expected":500,"actual":500,"ok":true}`
- PASS `uniqueInvoiceNumbers`: `{"expected":500,"actual":500,"ok":true}`
- PASS `gaplessPerBusiness`: `{"ok":true,"detail":[{"n":5,"seq":"1..5"},{"n":5,"seq":"1..5"},{"n":5,"seq":"1..5"},{"n":5,"seq":"1..5"},{"n":480,"seq":"1..480"}]}`
- PASS `invoiceNumberMaxLength`: `{"expected":"<= 16","actual":16,"ok":true}`
- PASS `concurrentRetriesReturnedOriginal`: `{"ok":true,"replayedHeader":60,"of":60}`
- PASS `lateRetriesReturnedOriginal`: `{"ok":true,"of":10}`
- PASS `changedBodyRejected409`: `{"expected":5,"actual":5,"ok":true}`
- PASS `paymentsRecordedEqualsUniqueGatewayPayments`: `{"recorded":220,"uniqueGatewayPayments":220,"ok":true}`
- PASS `noPaymentRecordedTwice`: `{"duplicateGatewayPaymentIds":0,"ok":true}`
- PASS `invoiceTotalsConsistentWithPayments`: `{"inconsistentInvoices":0,"ok":true}`
- PASS `reconciliationRecoveredDroppedWebhooks`: `{"dropped":20,"recordedViaReconciliation":20,"scriptFirstRun":{"checked":220,"recorded":20,"duplicate":200,"unknownOrder":0,"notCaptured":0,"mismatch":0,"refundsChecked":0,"refundsRecorded":0},"scriptSecondRun":{"checked":220,"recorded":0,"duplicate":220,"unknownOrder":0,"notCaptured":0,"mismatch":0,"refundsChecked":0,"refundsRecorded":0},"ok":true}`
- PASS `allPdfsReady`: `{"ready":500,"of":500,"ok":true}`
- PASS `maxPdfLatencyUnder30s`: `{"maxSeconds":13.68,"targetSeconds":30,"ok":true}`
- PASS `paymentFlowErrors`: `{"failures":0,"ok":true}`
- PASS `readsStayFastDuringBurst`: `{"p95Ms":50.5,"maxAllowedMs":500,"errors":0,"ok":true}`
- PASS `smallTenantCreatesNotBlocked`: `{"p95Ms":273.8,"maxAllowedMs":2000,"ok":true}`
- PASS `smallTenantPdfsNotStarved`: `{"maxSeconds":1.45,"maxAllowedSeconds":10,"ok":true}`

**All checks passed.** Raw output: [`docs/load-results/latest.json`](load-results/latest.json).
<!-- RESULTS:END -->
