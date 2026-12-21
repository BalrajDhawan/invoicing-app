import { hostname } from 'node:os';
import {
  claimJob,
  completeJob,
  heartbeat,
  failJob,
  getPool,
  jobsTotal,
  logger,
  relayOutboxBatch,
  type Db,
  type Job,
} from '@inv/core';
import { PdfPool } from './pdf-pool';
import { handlers, markPdfFailed, PermanentError, type HandlerCtx } from './handlers';
import { schedulerTick } from './scheduler';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface WorkerOptions {
  /** Slots for non-PDF jobs (notifications, analytics, fan-outs). */
  concurrency: number;
  /** PDF render threads; one claim slot per thread. */
  pdfThreads: number;
  db?: Db;
  pollMs?: number;
  /** Max running jobs of one kind per tenant while other tenants are waiting. */
  tenantCap?: number;
  scheduler?: boolean;
}

export async function startWorker(opts: WorkerOptions): Promise<() => Promise<void>> {
  const db = opts.db ?? getPool();
  const workerId = `${hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  const pdfPool = new PdfPool(opts.pdfThreads);
  const ctx: HandlerCtx = { db, pdfPool };
  const pollMs = opts.pollMs ?? 100;
  let stopping = false;
  const loops: Promise<void>[] = [];

  const runSlot = async (kinds: string[], tenantCap: number, leaseSeconds: number) => {
    while (!stopping) {
      let job: Job | null = null;
      try {
        job = await claimJob(db, workerId, kinds, { tenantCap, leaseSeconds });
      } catch (err) {
        logger.error({ err }, 'claim failed');
        await sleep(1000);
        continue;
      }
      if (!job) {
        await sleep(pollMs + Math.random() * pollMs);
        continue;
      }
      const t0 = performance.now();
      // Long jobs (plan-notice fan-out, slow providers) keep their lease alive instead of being re-run elsewhere.
      const hb = setInterval(() => void heartbeat(db, job!.id, workerId, leaseSeconds).catch(() => {}), (leaseSeconds * 1000) / 3);
      try {
        const h = handlers[job.kind];
        if (!h) throw new PermanentError(`no handler for ${job.kind}`);
        await h(ctx, job);
        await completeJob(db, job.id, workerId);
        jobsTotal.inc({ kind: job.kind, outcome: 'done' });
      } catch (err: any) {
        const msg = String(err?.message ?? err);
        if (err instanceof PermanentError) job.attempts = job.max_attempts;
        const outcome = await failJob(db, job, workerId, msg).catch(() => 'retry' as const);
        jobsTotal.inc({ kind: job.kind, outcome });
        logger.warn({ jobId: job.id, kind: job.kind, attempts: job.attempts, outcome, err: msg }, 'job failed');
        if (outcome === 'dead' && job.kind === 'pdf.render') await markPdfFailed(ctx, job, msg).catch(() => {});
      }
      clearInterval(hb);
      if (performance.now() - t0 > 5000) logger.warn({ jobId: job.id, kind: job.kind }, 'slow job');
    }
  };

  // Outbox relay
  loops.push(
    (async () => {
      while (!stopping) {
        try {
          const n = await relayOutboxBatch(db, 500);
          if (n < 500) await sleep(pollMs);
        } catch (err) {
          logger.error({ err }, 'outbox relay failed');
          await sleep(1000);
        }
      }
    })(),
  );

  // PDF slots: interactive priority first; fairness cap so one tenant cannot take every thread.
  const pdfCap = opts.tenantCap ?? Math.max(1, opts.pdfThreads - 1);
  for (let i = 0; i < opts.pdfThreads; i++) loops.push(runSlot(['pdf.render'], pdfCap, 60));

  // Other slots
  const otherKinds = Object.keys(handlers).filter((k) => k !== 'pdf.render');
  const otherCap = opts.tenantCap ?? Math.max(1, Math.floor(opts.concurrency / 2));
  for (let i = 0; i < opts.concurrency; i++) loops.push(runSlot(otherKinds, otherCap, 120));

  if (opts.scheduler !== false) {
    loops.push(
      (async () => {
        while (!stopping) {
          await schedulerTick(db);
          await sleep(5000);
        }
      })(),
    );
  }

  logger.info({ workerId, pdfThreads: opts.pdfThreads, concurrency: opts.concurrency }, 'worker started');
  return async () => {
    stopping = true;
    await Promise.race([Promise.all(loops), sleep(10_000)]);
    await pdfPool.close();
  };
}
