# ADR 0002: Postgres-backed job queue in the build, SQS in production

- Status: accepted
- Date: 2026-12-21

## Context
Background work (PDF, email, reminders, reconciliation, notices) must never block invoice creation and must survive
crashes and retries. The build must run with one command locally and on a free host with only Postgres.

## Decision
A `jobs` table: claim with `FOR UPDATE SKIP LOCKED`, leases (`locked_until`) and a reaper, exponential backoff with
jitter, dead-letter status, dedupe keys for active jobs, two priorities, and a per-tenant running cap with a
work-conserving fallback. A transactional outbox feeds it; the relay inserts jobs and marks the outbox row published in
one transaction.

Production: keep the outbox; the relay publishes to SQS (queues per priority plus a heavy-tenant queue, DLQs,
visibility timeout as the lease). Alternative considered: BullMQ on Redis (good per-group concurrency, but Redis
becomes a durable dependency).

## Consequences
- No extra infrastructure locally; enqueue is exactly-once relative to the business transaction.
- At scale the queue's writes and vacuum compete with the main workload, and fairness needs a scan; that is why
  production moves to SQS. The fairness check is a per-candidate `count(*)` of the tenant's running jobs: a claim's
  cost grows with the backlog, and two workers claiming at the same instant can both pass the cap (soft cap).
- Long jobs extend their lease with a heartbeat (every lease/3); dead jobs can be requeued via `POST /admin/jobs/requeue`. Handlers are idempotent either way (deterministic PDF keys, unique constraints, dedupe keys).
