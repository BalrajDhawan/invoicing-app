import type { FastifyInstance, FastifyReply } from 'fastify';
import { signupSchema, loginSchema } from '@inv/shared';
import {
  AppError,
  config,
  createSession,
  deleteSession,
  getPool,
  hashPassword,
  one,
  track,
  verifyPassword,
  withTx,
  SESSION_TTL_DAYS,
} from '@inv/core';
import { SESSION_COOKIE, requireAuth, auth } from '../context';

function setSessionCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    maxAge: SESSION_TTL_DAYS * 86400,
  });
}

/** Onboarding: a sample customer and item so the first invoice takes a few taps. */
export async function createOnboardingSamples(tx: any, businessId: string, stateCode: string) {
  await tx.query(
    `INSERT INTO customers (business_id, name, phone, email, state_code, address)
     VALUES ($1, 'Sample Customer', '9999999999', NULL, $2, 'Edit or replace me')`,
    [businessId, stateCode],
  );
  await tx.query(
    `INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp, unit) VALUES
       ($1, 'Consulting (per hour)', '9983', 150000, 1800, 'hr'),
       ($1, 'Sample product', '8471', 49900, 1800, 'pc')`,
    [businessId],
  );
}

export async function authRoutes(app: FastifyInstance) {
  app.post('/signup', async (req, reply) => {
    const input = signupSchema.parse(req.body);
    const passwordHash = await hashPassword(input.password);
    const db = getPool();
    const result = await withTx(db, async (tx) => {
      const exists = await one(tx, `SELECT 1 FROM users WHERE email = $1`, [input.email]);
      if (exists) throw new AppError(409, 'email_taken', 'An account with this email already exists. Try logging in.');
      const biz = await one<{ id: string }>(
        tx,
        `INSERT INTO businesses (name, state_code, phone, onboarded_at) VALUES ($1, $2, $3, now()) RETURNING id`,
        [input.businessName, input.stateCode, input.phone ?? null],
      );
      const user = await one<{ id: string }>(
        tx,
        `INSERT INTO users (business_id, email, password_hash) VALUES ($1, $2, $3) RETURNING id`,
        [biz!.id, input.email, passwordHash],
      );
      await createOnboardingSamples(tx, biz!.id, input.stateCode);
      await track(tx, { businessId: biz!.id, userId: user!.id, name: 'signup' });
      const token = await createSession(tx, user!.id, biz!.id);
      return { token, userId: user!.id, businessId: biz!.id };
    });
    setSessionCookie(reply, result.token);
    return reply.status(201).send({ userId: result.userId, businessId: result.businessId });
  });

  app.post('/login', async (req, reply) => {
    const input = loginSchema.parse(req.body);
    const db = getPool();
    const user = await one<any>(db, `SELECT id, business_id, password_hash FROM users WHERE email = $1`, [input.email]);
    if (!user || !(await verifyPassword(input.password, user.password_hash))) {
      throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect.');
    }
    const token = await createSession(db, user.id, user.business_id);
    setSessionCookie(reply, token);
    return { userId: user.id, businessId: user.business_id };
  });

  app.post('/logout', async (req, reply) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) await deleteSession(getPool(), token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/me', { preHandler: requireAuth }, async (req) => {
    const a = auth(req);
    const biz = await one<any>(getPool(), `SELECT * FROM businesses WHERE id = $1`, [a.businessId]);
    return {
      user: { id: a.userId, email: a.email },
      business: {
        id: biz.id,
        name: biz.name,
        gstin: biz.gstin,
        stateCode: biz.state_code,
        address: biz.address,
        phone: biz.phone,
        invoicePrefix: biz.invoice_prefix,
        defaultGstRateBp: biz.default_gst_rate_bp,
        defaultDueDays: biz.default_due_days,
        upiId: biz.upi_id,
        planCode: biz.plan_code,
      },
    };
  });
}
