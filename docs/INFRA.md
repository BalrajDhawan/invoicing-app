# Infrastructure proposal (production)

AWS in Mumbai (ap-south-1) as the default: Indian data residency for financial data, low latency to users,
and managed services for the parts that should not be self-run (database, queue, storage). The same shape works on
GCP (Cloud Run + Cloud SQL + Pub/Sub + GCS).

## Layout

```mermaid
flowchart TB
  U[Users / customers] --> CF[CloudFront + AWS WAF<br/>TLS, caching of static assets,<br/>rate limits per IP and per business header]
  CF --> ALB[Application Load Balancer]
  subgraph VPC["VPC (2 AZs)"]
    subgraph Public subnets
      ALB
      NAT[NAT gateway]
    end
    subgraph Private subnets
      WEB[ECS Fargate: web<br/>Next.js, 2+ tasks]
      API[ECS Fargate: api<br/>Fastify, 2+ tasks]
      WPDF[ECS Fargate Spot: pdf-worker<br/>0-N tasks on queue age]
      WGEN[ECS Fargate: worker<br/>relay, notify, scheduler, reconcile]
      PROXY[RDS Proxy]
      RDS[(RDS Postgres 16<br/>Multi-AZ primary)]
      RR[(Read replica)]
      EC[(ElastiCache Redis<br/>sessions cache, rate-limit counters)]
    end
  end
  ALB --> WEB
  ALB --> API
  WEB --> API
  API --> PROXY --> RDS
  API --> RR
  API --> EC
  WGEN --> PROXY
  WPDF --> PROXY
  RDS --> RR
  WGEN --> SQS[[SQS: interactive, bulk, heavy-tenant, DLQs]]
  SQS --> WPDF
  SQS --> WGEN
  WPDF --> S3[(S3: PDFs, versioned keys,<br/>lifecycle to IA / Glacier IR)]
  API --> S3
  WGEN --> SES[SES email]
  WGEN --> WA[WhatsApp BSP]
  WGEN --> RZP[Razorpay API]
  RZP -- webhooks --> CF
  EB[EventBridge Scheduler] --> WGEN
  SM[Secrets Manager] -.-> API
  SM -.-> WGEN
  CW[CloudWatch logs, metrics, alarms<br/>+ X-Ray / OpenTelemetry traces] -.-> VPC
```

| Concern | Choice | Notes |
|---|---|---|
| Edge | CloudFront + WAF | Managed rule sets, bot control on signup/login, rate limits: per IP and per business (header set by API) |
| Compute | ECS Fargate (API, web, workers), Fargate Spot for PDF workers | No servers to patch; Spot is fine for idempotent, retryable PDF jobs |
| Database | RDS Postgres 16, Multi-AZ, read replica, RDS Proxy | PITR, automated backups 35 days, Performance Insights |
| Queue | SQS standard queues + DLQs | Replaces the build's Postgres `jobs` table; the outbox relay publishes to SQS |
| Cache | ElastiCache Redis (small, 2 nodes) | Session lookup cache and rate-limit counters only; not a source of truth |
| Storage | S3 (SSE-KMS, versioning, lifecycle) | Deterministic keys `tenant/invoice/vN.pdf`, `If-None-Match` create-if-absent; downloads via short-lived signed URLs |
| Secrets | Secrets Manager | DB credentials (rotated), gateway keys, webhook secrets, link-signing secret (supports two active keys for rotation) |
| Observability | CloudWatch + OpenTelemetry | Dashboards for create latency, queue age, PDF latency, webhook results; alarms to on-call |
| IaC / CI | Terraform (or CDK), GitHub Actions | Plan on PR, apply on merge to main; image scan; migrations as a separate pipeline step |

## Deploys: zero downtime by default

- **Blue/green** for API and web via ECS + CodeDeploy (or rolling with minimum healthy 100%): new tasks pass health
  checks (`/health`, which checks the DB) before receiving traffic; automatic rollback on alarm (5xx rate, p95 latency).
- **Workers** drain: on SIGTERM they stop claiming, finish in-flight jobs (lease covers the rest; anything unfinished is
  re-queued by lease expiry or SQS visibility timeout). Every job is idempotent, so a redelivery is harmless.
- **Expand–contract migrations:** (1) expand — add nullable columns / new tables / indexes `CONCURRENTLY`, deploy code
  that writes both; (2) backfill in batches; (3) switch reads; (4) contract — drop old columns in a later release.
  Never rename or drop in the same release that stops using a column. In production migrations run as a one-off
  task before the deploy (`node dist/migrate.js`) with `RUN_MIGRATIONS=false` on the API and worker services. For local
  and single-service hosting the API/worker apply them at boot instead (the default, `RUN_MIGRATIONS=true`). Either way
  the migrator holds an advisory lock and sets `lock_timeout` (5 s, `MIGRATION_LOCK_TIMEOUT`) per migration, so a
  migration fails fast rather than queueing behind traffic and stalling the table.
- **Feature flags** for risky changes (e.g. a new PDF template) so rollback does not need a deploy.

## Secrets and operator surface

- In `NODE_ENV=production` the API and worker **refuse to start** if any secret is missing, shorter than 16
  characters or a dev default, or if cookies are not `Secure` (docker compose on `http://localhost` opts out
  explicitly with `ALLOW_INSECURE_COOKIES=true`). Render generates every secret in `render.yaml`.
- Admin, `/metrics` and `/ops/*` are **not reachable through the public origin**: the Next.js rewrite excludes them,
  and in single-container hosting the API listens on 127.0.0.1 only. Scrape metrics and call admin routes from the
  internal network (or a bastion / VPN). The admin token is compared in constant time.
- The mock gateway's routes are only mounted when `PAYMENT_GATEWAY=mock`, and its server-to-server endpoints (create
  order, list payments/refunds, refund) require its API key, as Razorpay's do.

## Hosted demo: cold starts and keep-warm

The demo runs on Render's free tier (`render.yaml`, deploys `main` on every push). A free instance sleeps after about
15 minutes without traffic and takes roughly 50 seconds to wake on the next request. During the review window,
`.github/workflows/keep-warm.yml` requests `https://parchi-6no0.onrender.com/health` every 10 minutes (and can be run
by hand from the Actions tab). Its limits: scheduled workflows run only from the default branch and GitHub may delay
or skip runs under load, so a cold start can still happen; GitHub disables schedules in public repositories after 60
days without activity; Render's free plan includes 750 instance hours a month, which one always-awake service fits.
In production none of this applies: services run on paid instances that do not sleep.

## Memory budget (single-service hosting)

The Render free instance has 512 MB. Measured with the production image under `docker run -m 512m` and the Render
settings (web + API + in-process worker with 1 PDF thread, `scripts/memory-smoke.mts`): seeding 300 invoices, then a
300-invoice burst (all 201 in 2.1 s) while ~600 PDFs rendered, peaked at **241 MiB**; no OOM, no restart. Steady
state: API + worker ~189 MB, Next.js standalone server ~101 MB, bash launcher 3 MB. What changed to get there: the
API/worker are compiled to plain JavaScript (no `tsx`, no npm wrappers), Next.js runs as `output: 'standalone'`, the
runtime image has production dependencies only, heap caps via `API_HEAP_MB` / `WEB_HEAP_MB`.

## Backups and disaster recovery

| | Target | How |
|---|---|---|
| RPO (data loss) | ≤ 5 minutes | RDS continuous backup / PITR (transaction logs shipped every 5 min); Multi-AZ synchronous standby means 0 for an AZ failure |
| RTO (downtime) | AZ failure: 1–2 min (automatic Multi-AZ failover). Region failure: ≤ 4 hours | Cross-region snapshot copy daily + cross-region read replica for faster promotion if the business wants a lower RTO |
| PDFs | No loss | S3 versioning + cross-region replication; re-render possible from DB (deterministic keys, immutable invoices) |
| Payments | No loss | Gateway is the source of truth for money; reconciliation replays any window after a restore |
| Drills | Quarterly | Restore PITR into a scratch instance, run the integrity checks from the load demo (gapless numbers, payments == gateway) |

## Financial-year-end runbook (31 March → 1 April): zero downtime

Why it matters: the last days of March are the year's biggest month-end (businesses close books), and at
00:00 IST on 1 April every business's numbering rolls to a new series.

**What the design already does:** the FY is part of the counter key, computed from the invoice date in IST, so the
first invoice dated 1 April starts `…/27-28/000001` with no job, no lock and no deploy. Tested at the boundary
(31 March 18:30 UTC). Invoice dates must be in the current financial year, so from 1 April a back-dated
31 March invoice is refused (see TRADEOFFS.md 3b); March invoices have to be issued by 31 March, or a configurable
grace window (not built) would allow them into the old series until the GSTR-1 due date.

Plan:

1. **Early March — load test at 2x target:** k6 `load/k6/month-end.js` against a production-sized staging copy
   (anonymized snapshot), 84 creates/s for 30 minutes plus reads and webhooks. Exit criteria: create p95 < 500 ms,
   oldest PDF job < 20 s, zero duplicate payments, zero numbering gaps (the load demo's checks), DB CPU < 60%.
2. **From 15 March — change freeze:** only fixes for production incidents, each with a rollback plan. No schema
   migrations from 20 March to 3 April.
3. **25 March — pre-scale:** raise ECS minimums (API 2x, PDF workers to the March peak estimate), raise RDS Proxy
   connection limits, warm the read replica, confirm SQS DLQs are empty, confirm on-call rota and escalation.
4. **31 March, 18:00–20:00 IST:** dashboards on screen: create latency, queue age, PDF latency, webhook errors,
   replica lag, DB CPU/locks. Practise the rollback of the last deploy.
5. **1 April 00:00 IST (18:30 UTC):** watch the first invoices of the new FY per region; verify with a query that
   new numbers start at 000001 for the new FY and that 31 March numbers have no gaps.
6. **1–3 April:** keep pre-scaled capacity until the month-start backlog (reminders, reports) drains; then scale back
   and lift the freeze after a short review.
7. Communicate in advance: in-app banner about the new series and a reminder in the last week of March to issue all
   March invoices before midnight on 31 March (back-dated March invoices are refused from 1 April).

## Rough monthly cost model

Approximate AWS ap-south-1 list prices (recalled, not quoted; check with the AWS pricing calculator) at the
**12-month target**, plus messaging. USD → INR at ₹85.

| Item | Sizing | ~USD / month |
|---|---|---|
| RDS Postgres Multi-AZ | db.r6g.large (2 vCPU, 16 GB) x2 (Multi-AZ) + 500 GB gp3 | 800 |
| Read replica | db.r6g.large + storage | 400 |
| RDS Proxy, backups, snapshots copy | | 120 |
| ECS Fargate: API + web | 4 tasks x 1 vCPU / 2 GB always on; +4 for month-end week | 220 |
| ECS Fargate: general worker | 1–2 tasks | 60 |
| ECS Fargate Spot: PDF workers | 1 small task baseline; ~8 vCPU for ~100 h at month-end | 60 |
| SQS | ~20 M requests | 10 |
| S3 + lifecycle | ~1.3 TB/year growth, mostly IA after 90 days; requests | 40 |
| CloudFront + WAF | ~1 TB transfer, managed rules, ~30 M requests | 150 |
| ElastiCache | 2 x cache.t4g.small | 50 |
| NAT gateway + data | 2 AZs | 100 |
| CloudWatch logs/metrics/alarms, X-Ray | log retention 30 days, sampling | 200 |
| Secrets Manager, KMS, misc | | 30 |
| **Infrastructure total** | | **~2,240 (≈ ₹1.9 lakh)** |
| Email (SES) | ~30 lakh emails | 300 (≈ ₹0.26 lakh) |
| WhatsApp reminders (utility templates via a BSP) | ~15 lakh messages at ~₹0.12–0.15 | ≈ ₹1.8–2.3 lakh |
| **Total running cost** | | **≈ ₹4–4.5 lakh / month** |

Against the revenue goal of ₹40 lakh/month that is **about 10–11%**, under the 25% target with room for error
(even double this estimate is ~22%).

### How cost gets from 75% to under 25% of revenue

Today: 75% of ₹12 lakh ≈ ₹9 lakh/month. The real breakdown was not given, so the "today" column below is an
**assumed** split that is typical for this kind of product. Every row is labelled with how the plan changes it.

| Line item (assumed today, ₹ lakh / month) | Today | After the changes, at 12-month scale | Step that changes it |
|---|---|---|---|
| PDF rendering fleet (Chrome browsers kept warm for month-end, all month) | 3.0 | 0.05 | pdfkit threads on Spot tasks that scale to near zero (~600 MB per warm browser vs tens of MB per thread, measured) |
| App servers (over-provisioned for month-end, always on) | 1.5 | 0.2 | autoscaling on CPU/queue age, scheduled month-end minimums only on the 25th–3rd |
| Database (large instance bought for dashboard reads) | 1.5 | 1.1 | read replica + precomputed dashboard aggregates, right-sized primary, reserved pricing after 3 months |
| Messaging (SMS/WhatsApp without dedupe or targeting) | 2.0 | 2.0–2.5 | volume grows with 2.5x invoices; dedupe, unpaid-only reminders and email-first keep it roughly flat per invoice |
| Storage, logs, CDN, misc | 1.0 | 0.6 | S3 lifecycle to IA/Glacier IR, sampled request logs, 30-day retention |
| **Total** | **9.0 (75% of ₹12 L)** | **≈ 4–4.5 (≈ 10–11% of ₹40 L)** | |

The detailed infrastructure estimate is the table above this section. Levers in more detail:

| Lever | Why it matters | Effect |
|---|---|---|
| **PDF library instead of headless Chrome** | Chrome needs ~100 concurrent ~400 MB renders at the 12-month peak, provisioned for month-end all month. pdfkit needs ~4–8 vCPU only during the burst. | Largest single saving: a fleet of memory-heavy always-on instances → ~$60/month of Spot tasks |
| **Scale workers to near zero outside month-end** | 50% of invoices arrive in 4 days; the other 26 days need a fraction of the capacity | Pay for the peak ~4 days, not 30 |
| **Right-size the database** | 42 writes/s at peak fits one mid-size primary + replica; reads moved to the replica, dashboard aggregates precomputed | Avoid over-provisioned DB instances bought for read load |
| **Storage lifecycle** | PDFs are rarely read after 90 days | ~45% cheaper per GB in IA, more in Glacier IR, still instantly downloadable |
| **Messaging discipline** | WhatsApp is the biggest variable cost; send reminders only for unpaid invoices, dedupe (built), respect quiet hours, email first where the customer has email | Keeps messaging proportional to invoices that need chasing |
| **Log volume** | Sample request logs, keep structured business events | CloudWatch ingestion is easy to overspend on |
| **Savings plans / reserved DB** after 3 months of stable usage | | ~20–30% off the steady baseline |

Revenue grows about 3.3x while infrastructure grows much less than linearly (most of it is fixed-size), so the ratio
falls even before the savings above.
