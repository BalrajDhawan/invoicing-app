# Load test

<!-- RESULTS:START -->
### Latest run: 2026-12-21T04:17:49.347Z

Machine: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 15.7 GB RAM, linux 6.18.44-fc-v3140, Node v22.23.5.
Postgres 16 on the same machine. API, worker, Postgres and the load generator all share these 4 vCPUs.
Config: PDF threads 3, worker slots 8, API write pool 20, per-tenant create concurrency 3.

| Measure | Result |
|---|---|
| Phase 0: 480 creates for one business, nothing else running (no webhooks/readers) | 1607 ms (298.8 creates/s), latency p50 847.3 ms, p95 1470.1 ms |
| Main burst: invoices created at once | 500 (big tenant 480, small tenants 4 x 5) + 60 concurrent duplicate retries |
| Burst wall time | 4175 ms (119.7 creates/s) |
| Create latency (client side) | p50 3499.6 ms, p95 3993.8 ms, max 4075.4 ms |
| Create latency, big tenant (480 creates queued for one business) | p50 3525.3 ms, p95 3996.1 ms |
| Create latency, small tenants during the same burst | p50 296.8 ms, p95 308.9 ms, max 312.4 ms |
| HTTP status of the 500 creates | {"201":500} |
| Read latency before burst (GET /invoices, /dashboard) | p50 2.8 ms, p95 6 ms |
| Read latency during burst (1097 requests, 4 readers) | p50 4.8 ms, p95 47.8 ms, max 270 ms, errors 0 |
| Webhook deliveries (incl. duplicates, shuffled) | 1480 from the mock gateway + 1480 extra replays |
| Payments recorded vs unique gateway payments | 220 vs 220 |
| Payment sources | reconciliation: 20, webhook: 200 |
| PDF queue drained (from burst start) | 16.73 s |
| PDF latency, created -> stored | p50 6.3 s, p95 11.94 s, max 12.62 s (target 30 s) |
| PDF latency, small tenants (fairness) | p50 0.89 s, max 1.52 s (big tenant max 12.62 s) |
| PDF render time per invoice (worker thread) | p50 78 ms, p95 184 ms |

Checks:

- PASS `invoicesCreated`: `{"expected":500,"actual":500,"ok":true}`
- PASS `uniqueInvoiceNumbers`: `{"expected":500,"actual":500,"ok":true}`
- PASS `gaplessPerBusiness`: `{"ok":true,"detail":[{"n":5,"seq":"1..5"},{"n":480,"seq":"1..480"},{"n":5,"seq":"1..5"},{"n":5,"seq":"1..5"},{"n":5,"seq":"1..5"}]}`
- PASS `invoiceNumberMaxLength`: `{"expected":"<= 16","actual":16,"ok":true}`
- PASS `concurrentRetriesReturnedOriginal`: `{"ok":true,"replayedHeader":60,"of":60}`
- PASS `lateRetriesReturnedOriginal`: `{"ok":true,"of":10}`
- PASS `changedBodyRejected409`: `{"expected":5,"actual":5,"ok":true}`
- PASS `paymentsRecordedEqualsUniqueGatewayPayments`: `{"recorded":220,"uniqueGatewayPayments":220,"ok":true}`
- PASS `noPaymentRecordedTwice`: `{"duplicateGatewayPaymentIds":0,"ok":true}`
- PASS `invoiceTotalsConsistentWithPayments`: `{"inconsistentInvoices":0,"ok":true}`
- PASS `reconciliationRecoveredDroppedWebhooks`: `{"dropped":20,"firstRun":{"checked":663,"recorded":20,"duplicate":643,"unknownOrder":0,"notCaptured":0},"secondRun":{"checked":663,"recorded":0,"duplicate":663,"unknownOrder":0,"notCaptured":0},"ok":true}`
- PASS `allPdfsReady`: `{"ready":500,"of":500,"ok":true}`
- PASS `maxPdfLatencyUnder30s`: `{"maxSeconds":12.62,"targetSeconds":30,"ok":true}`
- PASS `paymentFlowErrors`: `{"failures":0,"ok":true}`

**All checks passed.** Raw output: [`docs/load-results/latest.json`](load-results/latest.json).
<!-- RESULTS:END -->
