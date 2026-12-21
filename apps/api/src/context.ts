import type { FastifyReply, FastifyRequest } from 'fastify';
import { getSession, AppError, getPool } from '@inv/core';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
    auth?: { userId: string; businessId: string; email: string };
  }
}

export const SESSION_COOKIE = 'sid';

export async function requireAuth(req: FastifyRequest, _reply: FastifyReply) {
  const token = req.cookies?.[SESSION_COOKIE];
  const s = await getSession(getPool(), token);
  if (!s) throw new AppError(401, 'unauthenticated', 'Please log in.');
  req.auth = { userId: s.user_id, businessId: s.business_id, email: s.email };
}

export function auth(req: FastifyRequest) {
  if (!req.auth) throw new AppError(401, 'unauthenticated', 'Please log in.');
  return req.auth;
}
