import type { FastifyInstance } from 'fastify';
import { getGateway, getPool, handleWebhook } from '@inv/core';

/**
 * Gateway webhooks. Respond fast; the handler only does DB work in one short transaction.
 * Non-2xx makes the gateway retry, which is safe because processing is idempotent.
 */
export async function webhookRoutes(app: FastifyInstance) {
  for (const name of ['mock', 'razorpay'] as const) {
    app.post(`/${name}`, async (req, reply) => {
      const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
      const r = await handleWebhook(getPool(), getGateway(name), raw, req.headers as any);
      if (r.status !== 200) req.log.warn({ gateway: name, result: r.result }, 'webhook rejected');
      return reply.status(r.status).send({ result: r.result });
    });
  }
}
