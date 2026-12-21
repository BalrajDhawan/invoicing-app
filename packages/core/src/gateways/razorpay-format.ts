import { createHmac, timingSafeEqual } from 'node:crypto';
import type { GatewayDispute, GatewayEvent, GatewayPayment, GatewayRefund } from './types';

/**
 * Razorpay webhook scheme: header X-Razorpay-Signature = hex(HMAC-SHA256(webhook_secret, raw_body)).
 * Event id header: X-Razorpay-Event-Id. The mock gateway emits exactly this format so the same
 * verification and parsing code path is exercised.
 */
export function signRazorpayBody(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyRazorpaySignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(signRazorpayBody(rawBody, secret), 'hex');
  let got: Buffer;
  try {
    got = Buffer.from(signature, 'hex');
  } catch {
    return false;
  }
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const header = (h: Record<string, string | string[] | undefined>, k: string) => {
  const v = h[k] ?? h[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

const notesOf = (n: unknown): Record<string, string> =>
  n && typeof n === 'object' && !Array.isArray(n) ? Object.fromEntries(Object.entries(n).map(([k, v]) => [k, String(v)])) : {};

export function paymentFromEntity(e: any): GatewayPayment {
  return {
    id: e.id,
    orderId: e.order_id,
    amountPaise: Number(e.amount),
    currency: String(e.currency ?? ''),
    status: e.status,
    method: e.method ?? null,
    notes: notesOf(e.notes),
    createdAt: new Date(Number(e.created_at) * 1000),
  };
}

export function refundFromEntity(e: any): GatewayRefund {
  return {
    id: e.id,
    paymentId: e.payment_id,
    amountPaise: Number(e.amount),
    currency: String(e.currency ?? ''),
    createdAt: new Date(Number(e.created_at) * 1000),
  };
}

export function disputeFromEntity(e: any): GatewayDispute {
  return { id: e.id, paymentId: e.payment_id, amountPaise: Number(e.amount), status: String(e.status ?? '') };
}

export function parseRazorpayEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): GatewayEvent {
  const body = JSON.parse(rawBody.toString('utf8'));
  const eventId = header(headers, 'x-razorpay-event-id');
  if (!eventId) throw new Error('missing x-razorpay-event-id');
  const entity = body?.payload?.payment?.entity;
  const refund = body?.payload?.refund?.entity;
  const dispute = body?.payload?.dispute?.entity;
  return {
    eventId,
    type: String(body.event),
    payment: entity ? paymentFromEntity(entity) : null,
    refund: refund ? refundFromEntity(refund) : null,
    dispute: dispute ? disputeFromEntity(dispute) : null,
    raw: body,
  };
}

export function razorpaySignatureHeader(headers: Record<string, string | string[] | undefined>) {
  return header(headers, 'x-razorpay-signature');
}
