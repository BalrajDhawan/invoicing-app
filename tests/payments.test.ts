import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  closePool,
  createInvoice,
  handleWebhook,
  many,
  one,
  reconcile,
  reconcileFromWatermark,
  signRazorpayBody,
  parseRazorpayEvent,
  verifyRazorpaySignature,
  type GatewayPayment,
  type GatewayRefund,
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
  refundBooks: GatewayRefund[] = [];
  async listPayments(_from?: Date, _to?: Date): Promise<GatewayPayment[]> {
    return this.books;
  }
  async listRefunds() {
    return this.refundBooks;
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

function event(type: string, paymentId: string, orderId: string, amount: number, status = 'captured', extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({
    entity: 'event',
    event: type,
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: 'INR', status, method: 'upi', created_at: Math.floor(Date.now() / 1000), ...extra } } },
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
    const viaWebhook: GatewayPayment = { id: `pay_w_${randomUUID().slice(0, 6)}`, orderId, amountPaise: 20000, status: 'captured', currency: 'INR', notes: {}, method: 'upi', createdAt: new Date() };
    const lost: GatewayPayment = { id: `pay_l_${randomUUID().slice(0, 6)}`, orderId, amountPaise: 30000, status: 'captured', currency: 'INR', notes: {}, method: 'upi', createdAt: new Date() };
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

  it('M1: an order the gateway created before we stored its id is matched by the signed orderRef note', async () => {
    const { invoice } = await setup();
    // Simulates a crash between our INSERT (status creating) and storing the gateway order id.
    const ref = await one<{ id: string }>(
      db(),
      `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise, status)
       SELECT business_id, id, 'mock', NULL, total_paise, 'creating' FROM invoices WHERE id = $1 RETURNING id`,
      [invoice.id],
    );
    const e = event('payment.captured', `pay_m1_${randomUUID().slice(0, 6)}`, 'order_unseen_1', invoice.totalPaise, 'captured', {
      notes: { orderRef: ref!.id, invoiceId: invoice.id },
    });
    const r = await handleWebhook(db(), gw, e.raw, e.headers);
    expect(r).toEqual({ status: 200, result: 'recorded' });
    const order = await one<any>(db(), `SELECT gateway_order_id, status FROM payment_orders WHERE id = $1`, [ref!.id]);
    expect(order).toMatchObject({ gateway_order_id: 'order_unseen_1', status: 'paid' });
  });

  it('M1: with no order row at all, the signed invoiceId note recovers the payment', async () => {
    const { invoice, businessId } = await setup();
    const e = event('payment.captured', `pay_m1b_${randomUUID().slice(0, 6)}`, `order_lost_${randomUUID().slice(0, 6)}`, invoice.totalPaise, 'captured', {
      notes: { invoiceId: invoice.id, businessId },
    });
    expect((await handleWebhook(db(), gw, e.raw, e.headers)).result).toBe('recorded');
    expect((await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [invoice.id])).status).toBe('paid');
  });

  it('M1: a truly unknown order is NOT consumed: 503 so the gateway retries, and the retry succeeds once the order exists', async () => {
    const { invoice, businessId } = await setup();
    const orderId = `order_late_${randomUUID().slice(0, 6)}`;
    const e = event('payment.captured', `pay_m1c_${randomUUID().slice(0, 6)}`, orderId, invoice.totalPaise);
    expect(await handleWebhook(db(), gw, e.raw, e.headers)).toEqual({ status: 503, result: 'unknown_order' });
    expect(await one(db(), `SELECT 1 FROM payment_events WHERE event_id = $1`, [e.headers['x-razorpay-event-id']])).toBeNull();
    await db().query(
      `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,'mock',$3,$4)`,
      [businessId, invoice.id, orderId, invoice.totalPaise],
    );
    expect((await handleWebhook(db(), gw, e.raw, e.headers)).result).toBe('recorded');
  });

  it('M3: a payment in another currency is stored as a mismatch and never marks the invoice paid', async () => {
    const { invoice, orderId } = await setup();
    const e = event('payment.captured', `pay_usd_${randomUUID().slice(0, 6)}`, orderId, invoice.totalPaise, 'captured', { currency: 'USD' });
    expect((await handleWebhook(db(), gw, e.raw, e.headers)).result).toBe('mismatch');
    const inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'issued', amount_paid_paise: 0 });
    expect((await one<any>(db(), `SELECT status, mismatch_reason FROM payments WHERE invoice_id = $1`, [invoice.id]))).toMatchObject({
      status: 'mismatch',
      mismatch_reason: 'currency USD',
    });
  });

  it('M3: refunds reduce amount_paid through the same locked path, once; a refund before its capture is retried', async () => {
    const { invoice, orderId } = await setup([{ description: 'R', quantity: 1, unitPricePaise: 10000, gstRateBp: 0 }]);
    const payId = `pay_rf_${randomUUID().slice(0, 6)}`;
    const refundEvt = (id: string, amount: number) => {
      const body = JSON.stringify({
        entity: 'event',
        event: 'refund.processed',
        payload: { refund: { entity: { id, payment_id: payId, amount, currency: 'INR', created_at: Math.floor(Date.now() / 1000) } } },
      });
      return { raw: Buffer.from(body), headers: { 'x-razorpay-signature': signRazorpayBody(body, SECRET), 'x-razorpay-event-id': `evt_${randomUUID()}` } };
    };
    const early = refundEvt(`rfnd_${randomUUID().slice(0, 6)}`, 4000);
    expect((await handleWebhook(db(), gw, early.raw, early.headers)).status).toBe(503); // capture not seen yet
    const cap = event('payment.captured', payId, orderId, 10000);
    await handleWebhook(db(), gw, cap.raw, cap.headers);
    expect((await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [invoice.id])).status).toBe('paid');
    // Gateway retries the early refund, plus a duplicate delivery of it
    await Promise.all([handleWebhook(db(), gw, early.raw, early.headers), handleWebhook(db(), gw, early.raw, early.headers)]);
    let inv = await one<any>(db(), `SELECT status, amount_paid_paise, paid_at FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'partially_paid', amount_paid_paise: 6000, paid_at: null });
    const rest = refundEvt(`rfnd_${randomUUID().slice(0, 6)}`, 6000);
    await handleWebhook(db(), gw, rest.raw, rest.headers);
    inv = await one<any>(db(), `SELECT status, amount_paid_paise FROM invoices WHERE id = $1`, [invoice.id]);
    expect(inv).toMatchObject({ status: 'issued', amount_paid_paise: 0 });
    expect(await many(db(), `SELECT 1 FROM refunds WHERE invoice_id = $1`, [invoice.id])).toHaveLength(2);
  });

  it('M3: a lost dispute takes the money back', async () => {
    const { invoice, orderId } = await setup([{ description: 'D', quantity: 1, unitPricePaise: 5000, gstRateBp: 0 }]);
    const payId = `pay_dp_${randomUUID().slice(0, 6)}`;
    const cap = event('payment.captured', payId, orderId, 5000);
    await handleWebhook(db(), gw, cap.raw, cap.headers);
    const body = JSON.stringify({
      entity: 'event',
      event: 'payment.dispute.lost',
      payload: { dispute: { entity: { id: `disp_${randomUUID().slice(0, 6)}`, payment_id: payId, amount: 5000, status: 'lost' } } },
    });
    const r = await handleWebhook(db(), gw, Buffer.from(body), { 'x-razorpay-signature': signRazorpayBody(body, SECRET), 'x-razorpay-event-id': `evt_${randomUUID()}` });
    expect(r.result).toBe('refund_recorded');
    expect((await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [invoice.id])).status).toBe('issued');
  });

  it('M2: the reconciliation watermark only advances on success, so an outage longer than any fixed window is caught up', async () => {
    const { invoice, orderId } = await setup([{ description: 'W', quantity: 1, unitPricePaise: 7000, gstRateBp: 0 }]);
    const g = new FakeGateway();
    (g as any).name = 'razorpay'; // separate watermark row from other tests
    await db().query(`UPDATE payment_orders SET gateway = 'razorpay' WHERE gateway_order_id = $1`, [orderId]);
    const sixHoursAgo = new Date(Date.now() - 6 * 3600_000);
    await db().query(
      `INSERT INTO reconciliation_state (gateway, reconciled_until) VALUES ('razorpay', $1)
       ON CONFLICT (gateway) DO UPDATE SET reconciled_until = $1`,
      [sixHoursAgo],
    );
    const old: GatewayPayment = { id: `pay_old_${randomUUID().slice(0, 6)}`, orderId, amountPaise: 7000, currency: 'INR', status: 'captured', method: 'upi', notes: {}, createdAt: new Date(Date.now() - 5 * 3600_000) };
    const seen: Array<[Date, Date]> = [];
    g.listPayments = async (from: Date, to: Date) => {
      seen.push([from, to]);
      throw new Error('gateway down');
    };
    await expect(reconcileFromWatermark(db(), g)).rejects.toThrow('gateway down');
    const after = await one<any>(db(), `SELECT reconciled_until, last_error FROM reconciliation_state WHERE gateway = 'razorpay'`);
    expect(new Date(after.reconciled_until).getTime()).toBe(sixHoursAgo.getTime());
    expect(after.last_error).toBe('gateway down');
    // Gateway is back: the next run starts from the old watermark (minus overlap) and records the 5-hour-old payment.
    g.listPayments = async (from: Date, to: Date) => {
      seen.push([from, to]);
      return [old].filter((p) => p.createdAt >= from && p.createdAt <= to);
    };
    const res = await reconcileFromWatermark(db(), g);
    expect(res.recorded).toBe(1);
    expect(seen[1][0].getTime()).toBeLessThan(sixHoursAgo.getTime());
    expect((await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [invoice.id])).status).toBe('paid');
  });
});
