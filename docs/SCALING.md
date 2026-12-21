# Scaling plan

The build runs on sample data. This is how the same design holds at the 12-month target, and where it would break first.

## Numbers

| | Today | 12-month target |
|---|---|---|
| Businesses | 80,000 (2,400 paying) | 2,00,000 |
| Invoices / month | 12 lakh | 30 lakh |
| Last 4 days of month | 6 lakh (50%) | ~15 lakh (assuming the same 50% share) |
| Month-end average | ~250 / min (~4 / s), **assuming ~10 business hours a day** (6 lakh / 4 days / 600 min). Over 24 h it is ~104 / min. | ~625 / min (~10 / s) on the same 10-hour assumption |
| Month-end burst | 1,000 / min (~17 / s) | 2,500 / min (~42 / s) |
| Top tenants | 4,000 x ~180 / month | assume ~10,000 x ~180 / month |
| Long tail | ~6 / month | ~6 / month |

**42 invoice writes per second is small for Postgres.** One create is one transaction of about 7 short statements
(see [ARCHITECTURE.md](ARCHITECTURE.md), flow 1). On the 4 vCPU development VM, with the API, worker, Postgres and the
load generator all sharing the CPU, one business alone reached the throughput shown in
[LOAD_TEST.md](LOAD_TEST.md) (phase 0, a few hundred creates per second, all serialized on that business's counter row);
different businesses do not contend at all. The target's peak is a fraction of that, spread across thousands of businesses.

**The real bottlenecks are PDF rendering and fairness**, and secondarily read traffic at month-end.

## PDF rendering: library vs headless Chrome

Measured on the 4 vCPU development VM with the same invoice content (`npx tsx scripts/chrome-pdf-bench.ts`,
`docs/load-results/pdf-bench.json`), one render at a time:

| | Headless Chromium (Playwright, **warm**: browser reused, new page per invoice) | pdfkit library |
|---|---|---|
| Render time | **p50 ~50 ms**, p95 ~58 ms; cold browser launch ~60 ms extra | **p50 ~91 ms**, p95 ~114 ms (load demo under contention: p50 ~83 ms) |
| Memory | **~600 MB PSS** for the browser process tree with one page | tens of MB per worker thread (worker with 3 threads ~220 MB RSS incl. Node itself; API + 1 thread in the 512 MB test ~190 MB) |
| Process model | separate browser processes; crashes, leaks and zombie pages must be supervised; pool sizing per instance | a function call on a worker thread inside the existing worker process |

**Correction to the first version of this document:** it quoted "typical" Chrome figures of 2–3 s per render and
claimed the library was ~25x faster. The benchmark does not support that: for a simple one-page invoice a **warm**
Chromium page is as fast as or faster than pdfkit. The 2–3 s figures come from setups that launch a browser per
render, load web fonts over the network or run many pages concurrently on small instances; none of that was measured
here. What the measurements do support is **memory and operational cost**: one warm Chromium needs roughly
600 MB before any concurrency, while a pdfkit thread needs tens of MB. Capacity at the target burst:

- pdfkit: 42 PDFs/s x ~0.09 s ≈ **4 CPU-seconds per second** → about 4 vCPUs busy, 8 with headroom, in small tasks
  that also run the rest of the worker.
- Chromium: similar CPU per render when warm, plus **~600 MB per browser** (more with several pages open) that must
  stay resident to stay warm — the memory, not the CPU, sets the instance size, and that is the cost difference.

So the choice still stands, for memory, image size, and having no browser fleet to supervise, not for raw speed.

The 30-second target: the load demo pushed 500 PDFs into the queue at once on 3 threads and the slowest was ready in
about 10 s. At 42/s sustained, 8 vCPUs of PDF workers (≈ 100 PDFs/s capacity) keep the queue near empty, so latency
stays around render time plus polling (well under 5 s). The 30 s target leaves room to absorb a burst while autoscaling
catches up: at 42/s for 30 s the queue can hold ~1,260 jobs before the target is missed even with zero scale-up, and
each extra vCPU drains ~12 PDFs/s.

Both columns above are measured on the same machine; neither was measured under production concurrency.

## Fairness and priorities

- **Two priorities.** `interactive` (the PDF of an invoice someone just created, the email they just asked for) always
  runs before `bulk` (historical re-renders, reminders, plan notices, exports).
- **Per-tenant cap.** A tenant already using its share of PDF slots is skipped while others wait, so one wholesaler
  importing 5,000 invoices cannot push a kirana store's single invoice past 30 s. Work-conserving: if only that
  tenant has work, it gets every worker. Measured in the load demo: small tenants' PDFs during the 480-invoice burst
  of the big tenant had max latency around 1–2.5 s across runs, vs ~10 s for the big tenant's last PDF.
- **Per-tenant create limiter in the API** (3 in flight per business per API instance) so a hot tenant's burst does not
  hold every DB connection; plus an edge rate limit per business in production (e.g. 300 creates/min, burst 1,000) that
  returns 429 with Retry-After. Bulk imports go through an async import job, not 5,000 POSTs.
- **Production queue:** SQS with one queue per priority. For fairness at scale: route the top ~1% tenants by volume to a
  separate "heavy" queue with its own worker share (or use SQS fair queues / message groups per tenant), so the default
  queue's latency is set by the long tail. With BullMQ, use per-tenant group concurrency.

## Postgres

- **Instance:** the write rate (tens per second) and data size (below) fit one primary comfortably
  (e.g. 4–8 vCPU, 32 GB, Multi-AZ). Connection count is the more likely limit: use RDS Proxy or PgBouncer
  (transaction pooling) in front, since API and worker tasks scale out.
- **Read replica** for lists, dashboard and export (the build already sends these through a separate pool;
  `READ_DATABASE_URL`). Invoice detail reads stay on the primary for read-your-writes.
- **Partition `invoices` and `invoice_lines` by month** (`created_at` range partitions, created ahead by a scheduled job).
  At 30 lakh/month that is 3.6 crore invoices and ~9 crore lines a year. Partitioning keeps indexes for the hot month
  small, makes month-end inserts touch one partition, and lets old partitions move to cheaper storage or be detached
  into an archive (still readable — directive 3). Uniqueness of `(business_id, fy, seq)` must then include the partition
  key, so it moves to the `invoice_counters` row (which is already the source of truth) plus a per-partition unique index.
- **Indexes** in the schema: `(business_id, created_at DESC)` for lists, `(business_id, status)`, a partial index on unpaid
  invoices by due date (reminders), a partial index on pending PDFs, `(gateway, gateway_payment_id)` unique,
  `(gateway, event_id)` unique. Customer/item autocomplete: `pg_trgm` GIN index per tenant column in production.
- **Hot tenants:** a top tenant creates ~180 invoices a month; even 10x that is far below what one counter row allows.
  The counter row lock is per business, so hot tenants never slow each other down. Their dashboards scan only their own
  rows (business_id-leading indexes); for the very largest, keep monthly aggregates in a summary table updated by the
  post-create job instead of aggregating on every dashboard load.
- **Job queue in Postgres** (build only) adds write load and dead tuples at month-end; tune autovacuum on `jobs` or move
  to SQS as planned ([ADR 0002](adr/0002-postgres-queue-in-build.md)). The fairness check is a per-candidate count, so a
  claim's cost grows with the backlog and two workers can both pass a tenant's cap at the same moment (a soft cap);
  acceptable for the build, one more reason for SQS at scale.
- **Outbox** table is append-only and cleaned after 7 days; at target it holds roughly 7 x 1 lakh rows/day = ~7 lakh rows.

## Storage growth

- Measured PDF size: ~30–35 KB for a typical invoice (the demo invoice was 28.8 KB; the Devanagari sample 35 KB).
  Fonts are subset per document.
- 30 lakh PDFs/month x ~35 KB ≈ **105 GB/month**, ~1.3 TB/year. Lifecycle: S3 Standard for 90 days, then
  Infrequent Access, then Glacier Instant Retrieval after a year (still immediately downloadable, directive 3).
  Deterministic keys mean re-rendering a missing file is always possible, so even losing a PDF is recoverable.
- Database: an invoice with lines and snapshots is ~2–3 KB including indexes → ~10 GB/month at target.

## Autoscaling

- **API:** stateless; scale on CPU and request count (target 50–60% CPU). Month-end: schedule a higher minimum from the
  25th (known pattern) instead of waiting for reactive scaling.
- **PDF and notify workers:** scale on queue depth and **oldest job age** (e.g. add a task when the oldest interactive job
  is older than 5 s; target backlog per task ≈ 10 s of work). Outside the month-end window this drops to one small task
  (or zero with a Lambda/SQS trigger for the trickle), which is a large part of the cost reduction in [INFRA.md](INFRA.md).
- **Scheduler:** one leader (EventBridge schedule or the `scheduler_runs` claim pattern already used).

## What breaks first, in order

1. A single tenant's burst of thousands of creates (an import) — answered by the async import path and edge limits.
2. DB connections when API/worker tasks scale out — RDS Proxy / PgBouncer.
3. Month-end dashboard reads on the primary — replica + per-tenant monthly aggregates.
4. Postgres-as-queue churn — SQS.
5. PDF capacity — only if workers do not scale; at ~80 ms/PDF it is the cheapest part to scale.
