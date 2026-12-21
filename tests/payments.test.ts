import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  closePool,
  createInvoice,
  handleWebhook,
  many,
  one,
  reconcile,
  signRazorpayBody,
  parseRazorpayEvent,
  verifyRazorpaySignature,
  type GatewayPayment,
  type PaymentGateway,
} from '../packages/core/src/index';
import { db, invoiceInput, key, makeBusiness } from './helpers';

afterAll(async () => {
  await closePool();
});

const SECRET = 'test-secret';

/** Test gateway: real Razorpay signature scheme, in-memory "gateway books" for reconciliation. */
class FakeGateway implements PaymentGateway {
  readonly name = 'mock' as const;
  books: GatewayPayment[] = [];
  async createOrder() {
    return { orderId: `order_${randomUUID()}`, checkoutUrl: '' };
  }
  verifyWebhook(raw: Buffer, h: any) {
    return verifyRazorpaySignature(raw, h['x-razorpay-signature'], SECRET);
  }
  parseWebhook(raw: Buffer, h: any) {
    return parseRazorpayEvent(raw, h);
  }
  async listPayments() {
    return this.books;
  }
}

async function setup(totalLines = invoiceInput('x').lines) {
  const { businessId, customerId } = await makeBusiness();
  const r = await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId, { lines: totalLines }) });
  const orderId = `order_${randomUUID().slice(0, 12)}`;
  await db().query(
    `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,'mock',$3,$4)`,
    [businessId, r.invoice.id, orderId, r.invoice.totalPaise],
  );
  return { businessId, invoice: r.invoice, orderId };
}

function event(type: string, paymentId: string, orderId: string, amount: number, status = 'captured') {
  const body = JSON.stringify({
    entity: 'event',
    event: type,
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, status, method: 'upi', created_at: Math.floor(Date.now() / 1000) } } },
  });
  return {
    raw: Buffer.from(body),
    headers: { 'x-razorpay-signature': signRazorpayBody(body, SECRET), 'x-razorpay-event-id': `evt_${randomUUID()}` },
  };
}

const gw = new FakeGateway();

describe('payment webhooks', () => {
  it('rejects a bad signature and stores nothing', async () => {
    const { invoice, orderId } = await setup();
    const e = event('payment.captured', 'pay_bad', orderId, invoice.totalPaise);
    const r = await handleWebhook(db(), gw, e.raw, { ...e.headers, 'x-razorpay-signature': 'deadbeef' });
    expect(r.status).toBe(401);
    expect(await one(db(), `SELECT 1 FROM payment_events WHERE event_id = $1`, [e.headers['x-razorpay-event-id']])).toBeNull();
  });

  it('10 concurrent duplicate deliveries + order.paid + late authorized record the payment exactly once', async () => {
    const { invoice, orderId } = await setup();
    const payId = `pay_${randomUUID().slice(0, 10)}`;
    const captured = event('payment.captured', payId, orderId, invoice.totalPaise);
    const orderPaid = event('order.paid', payId, orderId, invoice.totalPaise);
    const authorized = event('payment.authorized', payId, orderId, invoice.totalPaise, 'authorized');
    const deliveries = [
      ...Array.from({ length: 10 }, () => captured),
      orderPaid,
      orderPaid,
      authorized, // arrives after capture (out of order)
    ].sort(() => Math.random() - 0.5);
    const results = await Promise.all(deliveries.map((d) => handleWebhook(db(), gw, d.raw, d.headers)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.result === 'recorded')).toHaveLength(1);
    const pays = await many(db(), `SELECT * FROM payments WHERE invoice_id = $1`, [invoice.id]);
    expect(pays).toHaveLength(1);
    const inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'paid', amount_paid_paise: invoice.totalPaise });
  });

  it('authorized-only never marks an invoice paid', async () => {
    const { invoice, orderId } = await setup();
    const e = event('payment.authorized', 'pay_auth_only', orderId, invoice.totalPaise, 'authorized');
    await handleWebhook(db(), gw, e.raw, e.headers);
    const inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'issued', amount_paid_paise: 0 });
  });

  it('partial payments arriving concurrently and out of order add up correctly', async () => {
    const { invoice, orderId } = await setup([{ description: 'Big', quantity: 1, unitPricePaise: 100000, gstRateBp: 0 }]);
    const parts = [30000, 30000, 40000].map((amt, i) => event('payment.captured', `pay_part_${i}_${randomUUID().slice(0, 6)}`, orderId, amt));
    const first = await handleWebhook(db(), gw, parts[0].raw, parts[0].headers);
    expect(first.result).toBe('recorded');
    let inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'partially_paid', amount_paid_paise: 30000 });
    await Promise.all([parts[2], parts[1], parts[2], parts[1]].map((p) => handleWebhook(db(), gw, p.raw, p.headers)));
    inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'paid', amount_paid_paise: 100000 });
    expect(await many(db(), `SELECT 1 FROM payments WHERE invoice_id = $1`, [invoice.id])).toHaveLength(3);
  });

  it('reconciliation records a payment whose webhook was lost, and never double counts one that arrived', async () => {
    const { invoice, orderId } = await setup([{ description: 'X', quantity: 1, unitPricePaise: 50000, gstRateBp: 0 }]);
    const viaWebhook: GatewayPayment = { id: `pay_w_${randomUUID().slice(0, 6)}`, orderId, amountPaise: 20000, status: 'captured', method: 'upi', createdAt: new Date() };
    const lost: GatewayPayment = { id: `pay_l_${randomUUID().slice(0, 6)}`, orderId, amountPaise: 30000, status: 'captured', method: 'upi', createdAt: new Date() };
    const e = event('payment.captured', viaWebhook.id, orderId, viaWebhook.amountPaise);
    await handleWebhook(db(), gw, e.raw, e.headers);
    gw.books = [viaWebhook, lost, { ...lost, id: 'pay_failed_x', status: 'failed' }];
    // Run reconciliation twice concurrently plus once more: still exactly two payments.
    await Promise.all([reconcile(db(), gw, { from: new Date(0), to: new Date() }), reconcile(db(), gw, { from: new Date(0), to: new Date() })]);
    const again = await reconcile(db(), gw, { from: new Date(0), to: new Date() });
    expect(again.recorded).toBe(0);
    const pays = await many<any>(db(), `SELECT source, amount_paise FROM payments WHERE invoice_id = $1 ORDER BY amount_paise`, [invoice.id]);
    expect(pays).toEqual([
      { source: 'webhook', amount_paise: 20000 },
      { source: 'reconciliation', amount_paise: 30000 },
    ]);
    const inv = await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv.status).toBe('paid');
    gw.books = [];
  });

  it('overpayment is recorded (money was received) but flagged', async () => {
    const { invoice, orderId } = await setup([{ description: 'X', quantity: 1, unitPricePaise: 1000, gstRateBp: 0 }]);
    const e1 = event('payment.captured', `pay_o1_${randomUUID().slice(0, 6)}`, orderId, 1000);
    const e2 = event('payment.captured', `pay_o2_${randomUUID().slice(0, 6)}`, orderId, 500);
    await handleWebhook(db(), gw, e1.raw, e1.headers);
    await handleWebhook(db(), gw, e2.raw, e2.headers);
    const flagged = await many<any>(db(), `SELECT overpaid FROM payments WHERE invoice_id = $1 ORDER BY created_at`, [invoice.id]);
    expect(flagged.map((f) => f.overpaid)).toEqual([false, true]);
  });
});
