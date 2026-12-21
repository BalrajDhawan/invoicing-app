import type { FastifyInstance } from 'fastify';
import { planVersionSchema } from '@inv/shared';
import { timingSafeEqual } from 'node:crypto';
import { AppError, config, getGateway, getPool, PlanChangeRejected, reconcile, schedulePlanVersion } from '@inv/core';
import { z } from 'zod';

/** Operator endpoints, protected by a static admin token (production: SSO + audit log). */
export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (req) => {
    const got = Buffer.from(String(req.headers['x-admin-token'] ?? ''));
    const want = Buffer.from(config.adminToken);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new AppError(403, 'forbidden', 'Admin token required');
  });

  app.post('/plans/:code/versions', async (req, reply) => {
    const code = z.enum(['free', 'pro']).parse((req.params as any).code);
    const input = planVersionSchema.parse(req.body);
    try {
      const r = await schedulePlanVersion(getPool(), code, { ...input, effectiveAt: new Date(input.effectiveAt) });
      return reply.status(201).send(r);
    } catch (e) {
      if (e instanceof PlanChangeRejected) {
        throw new AppError(422, 'notice_period_required', e.message, { earliestAllowed: e.earliestAllowed });
      }
      throw e;
    }
  });

  app.post('/reconcile', async (req) => {
    const b = z.object({ minutes: z.number().int().min(1).max(60 * 24 * 7).default(60) }).parse(req.body ?? {});
    const to = new Date();
    const from = new Date(to.getTime() - b.minutes * 60_000);
    return reconcile(getPool(), getGateway(), { from, to });
  });

  /** Dead-letter recovery: put dead jobs (one id, or all of a kind) back on the queue. */
  app.post('/jobs/requeue', async (req) => {
    const b = z.object({ id: z.number().int().optional(), kind: z.string().max(60).optional() }).refine((v) => v.id || v.kind, 'id or kind').parse(req.body ?? {});
    const r = await getPool().query(
      `UPDATE jobs SET status = 'queued', attempts = 0, run_at = now(), last_error = NULL, finished_at = NULL
       WHERE status = 'dead' AND ($1::bigint IS NULL OR id = $1) AND ($2::text IS NULL OR kind = $2)`,
      [b.id ?? null, b.kind ?? null],
    );
    return { requeued: r.rowCount };
  });

  app.post('/businesses/:id/plan', async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const { planCode } = z.object({ planCode: z.enum(['free', 'pro']) }).parse(req.body);
    await getPool().query(`UPDATE businesses SET plan_code = $2 WHERE id = $1`, [id, planCode]);
    return { ok: true };
  });
}
