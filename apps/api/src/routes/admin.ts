import type { FastifyInstance } from 'fastify';
import { planVersionSchema } from '@inv/shared';
import { AppError, config, getGateway, getPool, PlanChangeRejected, reconcile, schedulePlanVersion } from '@inv/core';
import { z } from 'zod';

/** Operator endpoints, protected by a static admin token (production: SSO + audit log). */
export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (req) => {
    if (req.headers['x-admin-token'] !== config.adminToken) throw new AppError(403, 'forbidden', 'Admin token required');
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

  app.post('/businesses/:id/plan', async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const { planCode } = z.object({ planCode: z.enum(['free', 'pro']) }).parse(req.body);
    await getPool().query(`UPDATE businesses SET plan_code = $2 WHERE id = $1`, [id, planCode]);
    return { ok: true };
  });
}
