import type { Db, Tx } from './db';
import { many, one, withTx } from './db';
import { AppError, notFound } from './errors';
import { verifyPublicToken } from './auth';
import { writeOutbox } from './outbox';
import type { GatewayPayment, PaymentGateway } from './gateways/types';
import { webhookTotal } from './metrics';

/** Public page "Pay" button: create a gateway order for the amount still due. */
export async function createCheckout(db: Db, gateway: PaymentGateway, token: string) {
  const invoiceId = verifyPublicToken(token);
  if (!invoiceId) throw notFound('Invoice');
  const inv = await one<any>(
    db,
    `SELECT id, business_id, number, status, total_paise, amount_paid_paise FROM invoices WHERE id = $1`,
    [invoiceId],
  );
  if (!inv || inv.status === 'void') throw notFound('Invoice');
  const due = inv.total_paise - inv.amount_paid_paise;
  if (due <= 0) throw new AppError(409, 'already_paid', 'This invoice is already paid.');
  // Reuse an open order for the same amount (avoids creating a new order on every click).
  const open = await one<any>(
    db,
    `SELECT gateway_order_id FROM payment_orders
     WHERE invoice_id = $1 AND gateway = $2 AND status = 'created' AND amount_paise = $3
       AND created_at > now() - interval '1 day'
     ORDER BY created_at DESC LIMIT 1`,
    [invoiceId, gateway.name, due],
  );
  if (open) {
    return { orderId: open.gateway_order_id, checkoutUrl: checkoutUrlFor(gateway, open.gateway_order_id), amountPaise: due };
  }
  const order = await gateway.createOrder({
    amountPaise: due,
    receipt: inv.number,
    notes: { invoiceId: inv.id, businessId: inv.business_id },
  });
  await db.query(
    `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,$3,$4,$5)`,
    [inv.business_id, inv.id, gateway.name, order.orderId, due],
  );
  return { orderId: order.orderId, checkoutUrl: order.checkoutUrl, amountPaise: due };
}

function checkoutUrlFor(gateway: PaymentGateway, orderId: string) {
  const base = process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000';
  return gateway.name === 'mock' ? `${base}/mock-gateway/checkout/${orderId}` : `${base}/pay/razorpay/${orderId}`;
}

export type RecordResult = 'recorded' | 'duplicate_payment' | 'unknown_order' | 'not_captured';

/**
 * The only code path that moves money onto an invoice. Called from a verified webhook or from
 * reconciliation (gateway API). UNIQUE(gateway, gateway_payment_id) guarantees a payment is counted once.
 * The invoice row is locked first so concurrent payments for one invoice serialize.
 */
export async function recordCapturedPayment(
  tx: Tx,
  gatewayName: string,
  p: GatewayPayment,
  source: 'webhook' | 'reconciliation',
): Promise<RecordResult> {
  if (p.status !== 'captured') return 'not_captured';
  if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) throw new Error('invalid payment amount');
  const order = await one<any>(
    tx,
    `SELECT id, invoice_id, business_id, amount_paise FROM payment_orders WHERE gateway = $1 AND gateway_order_id = $2`,
    [gatewayName, p.orderId],
  );
  if (!order) return 'unknown_order';
  const inv = await one<any>(
    tx,
    `SELECT id, total_paise, amount_paid_paise, status FROM invoices WHERE id = $1 FOR UPDATE`,
    [order.invoice_id],
  );
  if (!inv) return 'unknown_order';
  const overpaid = inv.amount_paid_paise + p.amountPaise > inv.total_paise;
  const ins = await one<{ id: string }>(
    tx,
    `INSERT INTO payments (business_id, invoice_id, order_id, gateway, gateway_payment_id, amount_paise, method,
       source, overpaid, captured_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (gateway, gateway_payment_id) DO NOTHING RETURNING id`,
    [order.business_id, inv.id, order.id, gatewayName, p.id, p.amountPaise, p.method, source, overpaid, p.createdAt],
  );
  if (!ins) return 'duplicate_payment';
  const newPaid = inv.amount_paid_paise + p.amountPaise;
  const fully = newPaid >= inv.total_paise;
  await tx.query(
    `UPDATE invoices SET amount_paid_paise = $2,
            status = CASE WHEN $3 THEN 'paid' ELSE 'partially_paid' END,
            paid_at = CASE WHEN $3 THEN COALESCE(paid_at, now()) ELSE paid_at END
     WHERE id = $1`,
    [inv.id, newPaid, fully],
  );
  const orderPaid = await one<{ s: number }>(
    tx,
    `SELECT COALESCE(sum(amount_paise),0)::bigint AS s FROM payments WHERE order_id = $1`,
    [order.id],
  );
  if (orderPaid!.s >= order.amount_paise) {
    await tx.query(`UPDATE payment_orders SET status = 'paid' WHERE id = $1`, [order.id]);
  }
  await writeOutbox(tx, {
    businessId: order.business_id,
    topic: 'payment.recorded',
    aggregateId: inv.id,
    payload: { paymentId: ins.id, amountPaise: p.amountPaise, source, overpaid },
  });
  return 'recorded';
}

/**
 * Webhook entry point. Signature is verified over the raw body before anything is stored.
 * payment_events UNIQUE(gateway, event_id) turns redeliveries into no-ops; payments UNIQUE(gateway_payment_id)
 * covers different events about the same payment (payment.captured + order.paid) and reconciliation.
 * Only "captured" moves money; "authorized" is never treated as paid.
 */
export async function handleWebhook(
  db: Db,
  gateway: PaymentGateway,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ status: number; result: string }> {
  if (!gateway.verifyWebhook(rawBody, headers)) {
    webhookTotal.inc({ gateway: gateway.name, result: 'bad_signature' });
    return { status: 401, result: 'bad_signature' };
  }
  let event;
  try {
    event = gateway.parseWebhook(rawBody, headers);
  } catch {
    webhookTotal.inc({ gateway: gateway.name, result: 'bad_payload' });
    return { status: 400, result: 'bad_payload' };
  }
  const result = await withTx(db, async (tx) => {
    const stored = await one(
      tx,
      `INSERT INTO payment_events (gateway, event_id, event_type, payload) VALUES ($1,$2,$3,$4)
       ON CONFLICT (gateway, event_id) DO NOTHING RETURNING id`,
      [gateway.name, event.eventId, event.type, JSON.stringify(event.raw)],
    );
    if (!stored) return 'duplicate_event';
    let r: string = 'ignored';
    if ((event.type === 'payment.captured' || event.type === 'order.paid') && event.payment) {
      r = await recordCapturedPayment(tx, gateway.name, event.payment, 'webhook');
    }
    await tx.query(`UPDATE payment_events SET result = $3 WHERE gateway = $1 AND event_id = $2`, [
      gateway.name,
      event.eventId,
      r,
    ]);
    return r;
  });
  webhookTotal.inc({ gateway: gateway.name, result });
  return { status: 200, result };
}

/**
 * Reconciliation: ask the gateway which payments it captured in the window and record any we missed
 * (lost webhook, endpoint down). Same recordCapturedPayment path, so it cannot double count.
 */
export async function reconcile(db: Db, gateway: PaymentGateway, window: { from: Date; to: Date }) {
  const payments = await gateway.listPayments(window.from, window.to);
  const counts = { checked: payments.length, recorded: 0, duplicate: 0, unknownOrder: 0, notCaptured: 0 };
  for (const p of payments) {
    const r = await withTx(db, (tx) => recordCapturedPayment(tx, gateway.name, p, 'reconciliation'));
    if (r === 'recorded') counts.recorded++;
    else if (r === 'duplicate_payment') counts.duplicate++;
    else if (r === 'unknown_order') counts.unknownOrder++;
    else counts.notCaptured++;
  }
  return counts;
}

export async function paymentsForInvoice(db: Db, invoiceId: string) {
  return many(
    db,
    `SELECT id, amount_paise, method, source, captured_at, gateway_payment_id, overpaid FROM payments
     WHERE invoice_id = $1 ORDER BY captured_at`,
    [invoiceId],
  );
}
