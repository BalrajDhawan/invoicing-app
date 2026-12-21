import { scrypt, randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import type { Queryable } from './db';
import { one } from './db';
import { config } from './config';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, saltB64, keyB64] = stored.split('$');
  if (algo !== 'scrypt') return false;
  const key = await scryptAsync(password, Buffer.from(saltB64, 'base64'), 32);
  const expected = Buffer.from(keyB64, 'base64');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const SESSION_TTL_DAYS = 30;

export async function createSession(q: Queryable, userId: string, businessId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await q.query(
    `INSERT INTO sessions (id, user_id, business_id, expires_at) VALUES ($1, $2, $3, now() + interval '${SESSION_TTL_DAYS} days')`,
    [sha256(token), userId, businessId],
  );
  return token;
}

export async function getSession(q: Queryable, token: string | undefined) {
  if (!token) return null;
  return one<{ user_id: string; business_id: string; email: string }>(
    q,
    `SELECT s.user_id, s.business_id, u.email FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
}

export async function deleteSession(q: Queryable, token: string) {
  await q.query(`DELETE FROM sessions WHERE id = $1`, [sha256(token)]);
}

// ---------- Public invoice links: unguessable signed tokens ----------
// token = base64url(uuid bytes) + "." + base64url(HMAC-SHA256(secret, uuid))[0..22]
function uuidToBytes(id: string) {
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}
function bytesToUuid(b: Buffer) {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function mac(id: string) {
  return createHmac('sha256', config.publicLinkSecret).update(`invoice:${id}`).digest('base64url').slice(0, 22);
}
export function signPublicToken(invoiceId: string): string {
  return `${uuidToBytes(invoiceId).toString('base64url')}.${mac(invoiceId)}`;
}
export function verifyPublicToken(token: string): string | null {
  const [idPart, sig] = token.split('.');
  if (!idPart || !sig) return null;
  const bytes = Buffer.from(idPart, 'base64url');
  if (bytes.length !== 16) return null;
  const id = bytesToUuid(bytes);
  const expected = Buffer.from(mac(id));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  return id;
}
export function publicInvoiceUrl(invoiceId: string) {
  return `${config.publicBaseUrl}/i/${signPublicToken(invoiceId)}`;
}
