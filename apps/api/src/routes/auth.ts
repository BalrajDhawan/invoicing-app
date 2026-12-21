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

/**
 * Onboarding: two sample items so the first invoice has something to pick. No sample customer: an invoice
 * to a fake customer would consume a real, immutable GST invoice number (and a fake phone number on WhatsApp).
 * The first-invoice screen asks for the real customer instead.
 */
export async function createOnboardingSamples(tx: any, businessId: string, _stateCode: string) {
  await tx.query(
    `INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp, unit, is_sample, created_at) VALUES
       ($1, 'Consulting (per hour)', '9983', 150000, 1800, 'hr', true, now()),
       ($1, 'Sample product', '8471', 49900, 1800, 'pc', true, now() - interval '1 second')`,
    [businessId],
  );
}

// ---- Login throttling (per IP + email, in memory; production adds an edge rate limit) ----
const FAILS = new Map<string, { n: number; until: number }>();
const MAX_FAILS = 10;
const WINDOW_MS = 15 * 60_000;
function throttleKey(ip: string, email: string) {
  return `${ip}|${email}`;
}
function checkThrottle(key: string) {
  const f = FAILS.get(key);
  if (f && f.n >= MAX_FAILS && f.until > Date.now()) {
    throw new AppError(429, 'too_many_attempts', 'Too many attempts. Try again in a few minutes.', {
      retryAfterSeconds: Math.ceil((f.until - Date.now()) / 1000),
    });
  }
}
function recordFail(key: string) {
  const f = FAILS.get(key);
  const now = Date.now();
  if (!f || f.until < now) FAILS.set(key, { n: 1, until: now + WINDOW_MS });
  else f.n++;
  if (FAILS.size > 50_000) FAILS.clear();
}
// Verifying against a dummy hash when the email is unknown keeps login timing the same for both cases.
const dummyHash = hashPassword('timing-equaliser-not-a-password');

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
    const key = throttleKey(req.ip, input.email);
    checkThrottle(key);
    const db = getPool();
    const user = await one<any>(db, `SELECT id, business_id, password_hash FROM users WHERE email = $1`, [input.email]);
    const ok = await verifyPassword(input.password, user ? user.password_hash : await dummyHash);
    if (!user || !ok) {
      recordFail(key);
      throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect.');
    }
    FAILS.delete(key);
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
