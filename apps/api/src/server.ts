import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { ZodError } from 'zod';
import { AppError, assertProductionConfig, config, getPool, httpRequestSeconds } from '@inv/core';
import { authRoutes } from './routes/auth';
import { appRoutes } from './routes/app';
import { publicRoutes } from './routes/public';
import { webhookRoutes } from './routes/webhooks';
import { mockGatewayRoutes } from './routes/mock-gateway';
import { adminRoutes } from './routes/admin';
import { opsRoutes } from './routes/ops';

export async function buildServer(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  assertProductionConfig();
  const tp = config.trustProxy;
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    // Only trust X-Forwarded-For from known hops (default: the Next.js rewrite on loopback), not from anyone.
    trustProxy: (/^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp.split(',').map((x) => x.trim())) as any,
    bodyLimit: 512 * 1024,
  });

  // Keep the raw body: webhook signatures are computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (!(body as Buffer).length) return done(null, {});
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch {
      done(new AppError(400, 'bad_json', 'Request body is not valid JSON'), undefined);
    }
  });

  await app.register(cookie, { secret: config.sessionSecret });

  app.addHook('onResponse', async (req, reply) => {
    httpRequestSeconds.observe(
      { method: req.method, route: req.routeOptions?.url ?? 'unknown', status: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      const retry = (err.details as any)?.retryAfterSeconds;
      if (retry) reply.header('retry-after', String(retry));
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'validation_failed',
          message: err.issues[0]?.message ?? 'Invalid input',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'Something went wrong. Please try again.' } });
  });

  getPool();
  await app.register(opsRoutes);
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(appRoutes);
  await app.register(publicRoutes, { prefix: '/public' });
  await app.register(webhookRoutes, { prefix: '/webhooks' });
  // The mock gateway exists only when it is the configured gateway (never alongside Razorpay).
  if (config.paymentGateway === 'mock') await app.register(mockGatewayRoutes, { prefix: '/mock-gateway/v1' });
  await app.register(adminRoutes, { prefix: '/admin' });
  return app;
}
