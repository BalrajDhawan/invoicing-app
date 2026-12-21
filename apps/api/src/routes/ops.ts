import type { FastifyInstance } from 'fastify';
import { getPool, registry, queueStats, queueDepth, queueOldestSeconds, deadJobs, one } from '@inv/core';

export async function opsRoutes(app: FastifyInstance) {
  app.get('/health', async (_req, reply) => {
    try {
      await getPool().query('SELECT 1');
      return { ok: true, db: 'up', time: new Date().toISOString() };
    } catch {
      return reply.status(503).send({ ok: false, db: 'down' });
    }
  });

  app.get('/metrics', async (_req, reply) => {
    const stats = await queueStats(getPool());
    queueDepth.reset();
    queueOldestSeconds.reset();
    deadJobs.reset();
    for (const s of stats) {
      if (s.status === 'queued') {
        queueDepth.inc({ kind: s.kind }, s.n);
        queueOldestSeconds.set({ kind: s.kind }, Math.max(s.oldest_s ?? 0, 0));
      }
      if (s.status === 'dead') deadJobs.set({ kind: s.kind }, s.n);
    }
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });

  /** JSON view of queue health for the load demo and the ops page. */
  app.get('/ops/queue', async () => {
    const db = getPool();
    const stats = await queueStats(db);
    const pdf = await one<any>(
      db,
      `SELECT count(*) FILTER (WHERE pdf_status = 'pending')::int AS pending,
              count(*) FILTER (WHERE pdf_status = 'failed')::int AS failed,
              count(*) FILTER (WHERE pdf_status = 'ready')::int AS ready
       FROM invoices WHERE created_at > now() - interval '1 day'`,
    );
    const outbox = await one<any>(db, `SELECT count(*)::int AS unpublished FROM outbox WHERE published_at IS NULL`);
    return { jobs: stats, pdfLast24h: pdf, outbox };
  });
}
