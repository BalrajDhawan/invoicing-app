import type { Queryable, Db } from './db';
import { many, one } from './db';

export const PRIORITY = { interactive: 0, bulk: 10 } as const;

export interface EnqueueOpts {
  kind: string;
  businessId?: string | null;
  payload?: Record<string, unknown>;
  priority?: number;
  runAt?: Date;
  dedupeKey?: string;
  maxAttempts?: number;
}

export interface Job {
  id: number;
  kind: string;
  business_id: string | null;
  payload: any;
  priority: number;
  attempts: number;
  max_attempts: number;
  created_at: Date;
}

/** Enqueue a job. With a dedupeKey, a second enqueue while one is queued/running is a no-op. */
export async function enqueue(q: Queryable, o: EnqueueOpts): Promise<number | null> {
  const row = await one<{ id: number }>(
    q,
    `INSERT INTO jobs (kind, business_id, payload, priority, run_at, dedupe_key, max_attempts)
     VALUES ($1, $2, $3, $4, COALESCE($5, now()), $6, $7)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`,
    [
      o.kind,
      o.businessId ?? null,
      JSON.stringify(o.payload ?? {}),
      o.priority ?? PRIORITY.bulk,
      o.runAt ?? null,
      o.dedupeKey ?? null,
      o.maxAttempts ?? 8,
    ],
  );
  return row?.id ?? null;
}

/**
 * Claim one job with FOR UPDATE SKIP LOCKED and a lease.
 *
 * Fairness: pass 1 skips tenants that already have >= tenantCap jobs of the same kind running,
 * so a big tenant's backlog cannot hold every worker while a small tenant waits. If pass 1 finds
 * nothing (only capped tenants have work), pass 2 claims without the cap so workers never sit idle.
 * Order inside a pass is priority (interactive before bulk), then run_at.
 */
export async function claimJob(
  db: Db,
  workerId: string,
  kinds: string[],
  opts: { tenantCap: number; leaseSeconds: number },
): Promise<Job | null> {
  for (const capped of [true, false]) {
    const job = await one<Job>(
      db,
      `WITH picked AS (
         SELECT j.id FROM jobs j
         WHERE j.status = 'queued' AND j.run_at <= now() AND j.kind = ANY($1::text[])
           AND ($2::boolean = false OR j.business_id IS NULL OR (
             SELECT count(*) FROM jobs r
             WHERE r.status = 'running' AND r.business_id = j.business_id AND r.kind = j.kind
           ) < $3)
         ORDER BY j.priority, j.run_at, j.id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs SET status = 'running', attempts = jobs.attempts + 1, locked_by = $4,
              locked_until = now() + make_interval(secs => $5), started_at = now()
       FROM picked WHERE jobs.id = picked.id
       RETURNING jobs.id, jobs.kind, jobs.business_id, jobs.payload, jobs.priority, jobs.attempts,
                 jobs.max_attempts, jobs.created_at`,
      [kinds, capped, opts.tenantCap, workerId, opts.leaseSeconds],
    );
    if (job) return job;
  }
  return null;
}

export async function completeJob(db: Db, id: number, workerId: string) {
  await db.query(
    `UPDATE jobs SET status = 'done', finished_at = now(), locked_until = NULL, last_error = NULL
     WHERE id = $1 AND locked_by = $2`,
    [id, workerId],
  );
}

/** Exponential backoff with jitter: ~2s, 4s, 8s ... capped at 10 min. */
export function backoffSeconds(attempts: number): number {
  const base = Math.min(600, 2 ** attempts);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

/** Failed attempt: retry later, or move to dead-letter status after max_attempts. */
export async function failJob(db: Db, job: Job, workerId: string, error: string): Promise<'retry' | 'dead'> {
  const dead = job.attempts >= job.max_attempts;
  await db.query(
    `UPDATE jobs SET status = $3, last_error = $4, locked_until = NULL,
            run_at = CASE WHEN $3 = 'queued' THEN now() + make_interval(secs => $5) ELSE run_at END,
            finished_at = CASE WHEN $3 = 'dead' THEN now() ELSE NULL END
     WHERE id = $1 AND locked_by = $2`,
    [job.id, workerId, dead ? 'dead' : 'queued', error.slice(0, 2000), backoffSeconds(job.attempts)],
  );
  return dead ? 'dead' : 'retry';
}

/** Extend a lease for long-running jobs. */
export async function heartbeat(db: Db, id: number, workerId: string, leaseSeconds: number) {
  await db.query(
    `UPDATE jobs SET locked_until = now() + make_interval(secs => $3) WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [id, workerId, leaseSeconds],
  );
}

/** Jobs whose lease expired (worker crashed) go back to the queue, or to dead-letter if out of attempts. */
export async function reapExpiredLeases(db: Db): Promise<number> {
  const r = await db.query(
    `UPDATE jobs SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
            last_error = COALESCE(last_error, '') || ' [lease expired]', locked_by = NULL, locked_until = NULL,
            finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END
     WHERE status = 'running' AND locked_until < now()`,
  );
  return r.rowCount ?? 0;
}

export async function queueStats(db: Queryable) {
  const rows = await many<{ kind: string; priority: number; status: string; n: number; oldest_s: number | null }>(
    db,
    `SELECT kind, priority, status, count(*)::int AS n,
            EXTRACT(EPOCH FROM (now() - min(CASE WHEN status = 'queued' THEN created_at END)))::float AS oldest_s
     FROM jobs WHERE status IN ('queued','running','dead') GROUP BY kind, priority, status`,
  );
  return rows;
}
