import type { FastifyInstance } from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError, config, getPool, many, notFound, one, signRazorpayBody } from '@inv/core';

/**
 * ============================  MOCK PAYMENT GATEWAY  ============================
 * Stands in for Razorpay because no keys are available. NOT a real gateway; no money moves.
 * - Orders/payments are stored in the separate `mock_gateway` schema (the "gateway's" own books).
 * - Webhooks use Razorpay's payload shape and signature scheme (HMAC-SHA256 hex in X-Razorpay-Signature).
 * - Test controls: duplicate deliveries, out-of-order delivery, dropped webhooks (for reconciliation), failures.
 * ================================================================================
 */
const rid = (p: string) => `${p}_${randomBytes(9).toString('base64url')}`;

const payBody = z.object({
  amountPaise: z.number().int().positive().optional(),
  method: z.enum(['upi', 'card', 'netbanking']).default('upi'),
  fail: z.boolean().default(false),
  deliver: z
    .object({
      mode: z.enum(['async', 'sync', 'none']).default('async'),
      duplicates: z.number().int().min(1).max(10).default(1),
      outOfOrder: z.boolean().default(false),
    })
    .default({ mode: 'async', duplicates: 1, outOfOrder: false }),
});

function paymentEntity(p: any, orderId: string, notes: Record<string, string> = {}) {
  return {
    id: p.id,
    entity: 'payment',
    amount: Number(p.amount_paise),
    currency: p.currency ?? 'INR',
    status: p.status,
    order_id: orderId,
    method: p.method,
    notes,
    captured: p.status === 'captured',
    created_at: Math.floor(new Date(p.created_at).getTime() / 1000),
  };
}

function refundEntity(r: any) {
  return {
    id: r.id,
    entity: 'refund',
    amount: Number(r.amount_paise),
    currency: 'INR',
    payment_id: r.payment_id,
    status: 'processed',
    created_at: Math.floor(new Date(r.created_at).getTime() / 1000),
  };
}

export interface MockDelivery {
  eventId: string;
  event: string;
  body: string;
  signature: string;
}

function buildEvents(payment: any, order: any, orderFullyPaid: boolean): MockDelivery[] {
  const events: Array<{ event: string; status: string }> =
    payment.status === 'failed'
      ? [{ event: 'payment.failed', status: 'failed' }]
      : [
          { event: 'payment.authorized', status: 'authorized' },
          { event: 'payment.captured', status: 'captured' },
          ...(orderFullyPaid ? [{ event: 'order.paid', status: 'captured' }] : []),
        ];
  return events.map(({ event, status }) => {
    const body = JSON.stringify({
      entity: 'event',
      account_id: 'acc_mock',
      event,
      contains: ['payment'],
      payload: { payment: { entity: paymentEntity({ ...payment, status }, order.id, order.notes ?? {}) } },
      created_at: Math.floor(Date.now() / 1000),
    });
    return { eventId: rid('evt'), event, body, signature: signRazorpayBody(body, config.mockWebhookSecret) };
  });
}

export async function deliver(d: MockDelivery, url = config.mockWebhookUrl) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': d.signature,
      'x-razorpay-event-id': d.eventId,
    },
    body: d.body,
  });
  return res.status;
}

function shuffle<T>(a: T[]): T[] {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

/** Server-to-server endpoints authenticate like Razorpay's API: HTTP Basic, key id + key secret. */
function requireKey(req: any) {
  const want = Buffer.from('Basic ' + Buffer.from(`rzp_mock:${config.mockKeySecret}`).toString('base64'));
  const got = Buffer.from(String(req.headers.authorization ?? ''));
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new AppError(401, 'unauthorized', 'Mock gateway API key required');
}

export async function mockGatewayRoutes(app: FastifyInstance) {
  app.post('/orders', async (req, reply) => {
    requireKey(req);
    const b = z
      .object({ amount: z.number().int().positive(), receipt: z.string().max(40).optional(), notes: z.record(z.string(), z.string()).optional() })
      .parse(req.body);
    const order = await one(
      getPool(),
      `INSERT INTO mock_gateway.orders (id, amount_paise, receipt, notes) VALUES ($1,$2,$3,$4)
       RETURNING id, amount_paise AS amount, receipt, status, created_at`,
      [rid('order'), b.amount, b.receipt ?? null, JSON.stringify(b.notes ?? {})],
    );
    return reply.status(201).send({ ...order, entity: 'order', currency: 'INR' });
  });

  app.get('/orders/:id', async (req) => {
    const id = (req.params as any).id;
    const order = await one<any>(
      getPool(),
      `SELECT o.id, o.amount_paise, o.receipt, o.notes, o.status,
              COALESCE((SELECT sum(amount_paise) FROM mock_gateway.payments p WHERE p.order_id = o.id AND p.status = 'captured'),0)::bigint AS amount_paid
       FROM mock_gateway.orders o WHERE o.id = $1`,
      [id],
    );
    if (!order) throw notFound('Order');
    return {
      id: order.id,
      amount: order.amount_paise,
      amountPaid: order.amount_paid,
      amountDue: Math.max(0, order.amount_paise - order.amount_paid),
      receipt: order.receipt,
      notes: order.notes,
      status: order.status,
    };
  });

  /** "Customer pays" on the mock checkout page (or the load test). */
  app.post('/orders/:id/pay', async (req) => {
    const id = (req.params as any).id;
    const b = payBody.parse(req.body ?? {});
    const db = getPool();
    const { payment, order, fullyPaid } = await (async () => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const order = await one<any>(client, `SELECT * FROM mock_gateway.orders WHERE id = $1 FOR UPDATE`, [id]);
        if (!order) throw notFound('Order');
        const paid = await one<{ s: number }>(
          client,
          `SELECT COALESCE(sum(amount_paise),0)::bigint AS s FROM mock_gateway.payments WHERE order_id = $1 AND status = 'captured'`,
          [id],
        );
        const due = order.amount_paise - paid!.s;
        const amount = b.amountPaise ?? due;
        if (!b.fail && (due <= 0 || amount > due)) throw new AppError(409, 'amount_exceeds_due', `Order has ${due} paise due`);
        const payment = await one<any>(
          client,
          `INSERT INTO mock_gateway.payments (id, order_id, amount_paise, status, method) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [rid('pay'), id, amount, b.fail ? 'failed' : 'captured', b.method],
        );
        const fullyPaid = !b.fail && paid!.s + amount >= order.amount_paise;
        if (fullyPaid) await client.query(`UPDATE mock_gateway.orders SET status = 'paid' WHERE id = $1`, [id]);
        await client.query('COMMIT');
        return { payment, order, fullyPaid };
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    })();

    const events = buildEvents(payment, order, fullyPaid);
    let deliveries: MockDelivery[] = [];
    for (const e of events) for (let i = 0; i < b.deliver.duplicates; i++) deliveries.push(e);
    if (b.deliver.outOfOrder) deliveries = shuffle(deliveries);
    const results: number[] = [];
    const run = async () => {
      // Concurrent when out-of-order is requested (true races), sequential otherwise.
      if (b.deliver.outOfOrder) {
        results.push(...(await Promise.all(deliveries.map((d) => deliver(d).catch(() => 0)))));
      } else {
        for (const d of deliveries) results.push(await deliver(d).catch(() => 0));
      }
    };
    if (b.deliver.mode === 'sync') await run();
    else if (b.deliver.mode === 'async') setTimeout(() => void run(), 50);
    return {
      paymentId: payment.id,
      status: payment.status,
      amountPaise: Number(payment.amount_paise),
      orderFullyPaid: fullyPaid,
      deliveries: deliveries.map((d) => ({ eventId: d.eventId, event: d.event })),
      deliveryStatuses: b.deliver.mode === 'sync' ? results : undefined,
      // Returned so test tools can replay the exact signed deliveries.
      signed: deliveries.map((d) => ({ eventId: d.eventId, body: d.body, signature: d.signature })),
    };
  });

  /** Razorpay-like list endpoint used by reconciliation: from/to are unix seconds. */
  app.get('/payments', async (req) => {
    requireKey(req);
    const q = z
      .object({
        from: z.coerce.number().int(),
        to: z.coerce.number().int(),
        count: z.coerce.number().int().min(1).max(100).default(100),
        skip: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query);
    const rows = await many<any>(
      getPool(),
      `SELECT p.*, o.notes FROM mock_gateway.payments p JOIN mock_gateway.orders o ON o.id = p.order_id
       WHERE p.created_at >= to_timestamp($1) AND p.created_at <= to_timestamp($2)
       ORDER BY p.created_at, p.id LIMIT $3 OFFSET $4`,
      [q.from, q.to, q.count, q.skip],
    );
    return { entity: 'collection', count: rows.length, items: rows.map((r) => paymentEntity(r, r.order_id, r.notes)) };
  });

  /** Operator refund (server-to-server). Emits a signed refund.processed webhook. */
  app.post('/payments/:id/refund', async (req) => {
    requireKey(req);
    const id = (req.params as any).id;
    const b = z.object({ amountPaise: z.number().int().positive().optional(), deliver: z.enum(['sync', 'none']).default('sync') }).parse(req.body ?? {});
    const db = getPool();
    const pay = await one<any>(db, `SELECT * FROM mock_gateway.payments WHERE id = $1 AND status = 'captured'`, [id]);
    if (!pay) throw notFound('Payment');
    const done = await one<{ s: number }>(db, `SELECT COALESCE(sum(amount_paise),0)::bigint AS s FROM mock_gateway.refunds WHERE payment_id = $1`, [id]);
    const amount = b.amountPaise ?? Number(pay.amount_paise) - done!.s;
    if (amount <= 0 || amount + done!.s > Number(pay.amount_paise)) throw new AppError(409, 'refund_exceeds_payment', 'Refund exceeds the payment');
    const rf = await one<any>(db, `INSERT INTO mock_gateway.refunds (id, payment_id, amount_paise) VALUES ($1,$2,$3) RETURNING *`, [rid('rfnd'), id, amount]);
    const order = await one<any>(db, `SELECT * FROM mock_gateway.orders WHERE id = $1`, [pay.order_id]);
    const body = JSON.stringify({
      entity: 'event',
      event: 'refund.processed',
      contains: ['refund', 'payment'],
      payload: {
        refund: { entity: refundEntity(rf) },
        payment: { entity: paymentEntity(pay, pay.order_id, order?.notes ?? {}) },
      },
      created_at: Math.floor(Date.now() / 1000),
    });
    const d: MockDelivery = { eventId: rid('evt'), event: 'refund.processed', body, signature: signRazorpayBody(body, config.mockWebhookSecret) };
    const status = b.deliver === 'sync' ? await deliver(d).catch(() => 0) : null;
    return { refundId: rf.id, amountPaise: amount, deliveryStatus: status, signed: { eventId: d.eventId, body: d.body, signature: d.signature } };
  });

  app.get('/refunds', async (req) => {
    requireKey(req);
    const q = z
      .object({
        from: z.coerce.number().int(),
        to: z.coerce.number().int(),
        count: z.coerce.number().int().min(1).max(100).default(100),
        skip: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query);
    const rows = await many<any>(
      getPool(),
      `SELECT * FROM mock_gateway.refunds WHERE created_at >= to_timestamp($1) AND created_at <= to_timestamp($2)
       ORDER BY created_at, id LIMIT $3 OFFSET $4`,
      [q.from, q.to, q.count, q.skip],
    );
    return { entity: 'collection', count: rows.length, items: rows.map(refundEntity) };
  });
}
