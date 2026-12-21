import type { Db, Tx } from './db';
import { many, one, withTx } from './db';
import { AppError, notFound } from './errors';
import { verifyPublicToken } from './auth';
import { config } from './config';
import { logger } from './logger';
import { writeOutbox } from './outbox';
import type { GatewayDispute, GatewayPayment, GatewayRefund, PaymentGateway } from './gateways/types';
import { paymentAnomalies, webhookTotal } from './metrics';
import { settlementStatus } from './settlement';
import { track } from './events';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Public page "Pay" button: create a gateway order for the amount still due.
 * Our payment_orders row is written (status 'creating') BEFORE the gateway call and its id travels in the
 * order notes and receipt. If we crash after the gateway created the order, the payment can still be matched
 * from the signed notes, so a captured payment can never become "unknown".
 */
export async function createCheckout(db: Db, gateway: PaymentGateway, token: string) {
  const invoiceId = verifyPublicToken(token);
  if (!invoiceId) throw notFound('Invoice');
  const inv = await one<any>(
    db,
    `SELECT id, business_id, number, status, total_paise, amount_paid_paise, amount_received_by_owner_paise FROM invoices WHERE id = $1`,
    [invoiceId],
  );
  if (!inv || inv.status === 'void') throw notFound('Invoice');
  const due = inv.total_paise - inv.amount_paid_paise - inv.amount_received_by_owner_paise;
  if (due <= 0) throw new AppError(409, 'already_paid', 'This invoice is already paid.');
  // Reuse an open order for the same amount (avoids creating a new order on every click).
  const open = await one<any>(
    db,
    `SELECT gateway_order_id FROM payment_orders
     WHERE invoice_id = $1 AND gateway = $2 AND status = 'created' AND gateway_order_id IS NOT NULL AND amount_paise = $3
       AND created_at > now() - interval '1 day'
     ORDER BY created_at DESC LIMIT 1`,
    [invoiceId, gateway.name, due],
  );
  if (open) {
    return { orderId: open.gateway_order_id, checkoutUrl: checkoutUrlFor(gateway, open.gateway_order_id), amountPaise: due };
  }
  const ref = await one<{ id: string }>(
    db,
    `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise, status)
     VALUES ($1,$2,$3,NULL,$4,'creating') RETURNING id`,
    [inv.business_id, inv.id, gateway.name, due],
  );
  let order: { orderId: string; checkoutUrl: string };
  try {
    order = await gateway.createOrder({
      amountPaise: due,
      receipt: ref!.id,
      notes: { invoiceId: inv.id, businessId: inv.business_id, orderRef: ref!.id, invoiceNumber: inv.number },
    });
  } catch (err) {
    // The gateway may or may not have created the order; the row stays and is matched by orderRef if a payment shows up.
    await db.query(`UPDATE payment_orders SET status = 'failed' WHERE id = $1 AND status = 'creating'`, [ref!.id]);
    logger.error({ err, orderRef: ref!.id }, 'gateway createOrder failed');
    throw new AppError(502, 'gateway_unavailable', 'Could not reach the payment gateway. Please try again.');
  }
  await db.query(`UPDATE payment_orders SET gateway_order_id = $2, status = 'created' WHERE id = $1`, [ref!.id, order.orderId]);
  return { orderId: order.orderId, checkoutUrl: order.checkoutUrl, amountPaise: due };
}

function checkoutUrlFor(gateway: PaymentGateway, orderId: string) {
  return gateway.name === 'mock'
    ? `${config.publicBaseUrl}/mock-gateway/checkout/${orderId}`
    : `${config.publicBaseUrl}/pay/razorpay/${orderId}`;
}

export type RecordResult = 'recorded' | 'duplicate_payment' | 'unknown_order' | 'not_captured' | 'mismatch';

/** Find our order for a gateway payment: by gateway order id, else by the signed notes (orderRef / invoiceId). */
async function resolveOrder(tx: Tx, gatewayName: string, p: GatewayPayment) {
  const byId = await one<any>(
    tx,
    `SELECT id, invoice_id, business_id, amount_paise FROM payment_orders WHERE gateway = $1 AND gateway_order_id = $2`,
    [gatewayName, p.orderId],
  );
  if (byId) return byId;
  const ref = p.notes.orderRef;
  if (ref && UUID.test(ref)) {
    const row = await one<any>(
      tx,
      `UPDATE payment_orders SET gateway_order_id = COALESCE(gateway_order_id, $3), status = CASE WHEN status IN ('creating','failed') THEN 'created' ELSE status END
       WHERE id = $1 AND gateway = $2 AND (gateway_order_id IS NULL OR gateway_order_id = $3)
       RETURNING id, invoice_id, business_id, amount_paise`,
      [ref, gatewayName, p.orderId],
    );
    if (row) {
      logger.warn({ orderRef: ref, gatewayOrderId: p.orderId }, 'payment matched to order by signed orderRef');
      return row;
    }
  }
  const invId = p.notes.invoiceId;
  if (invId && UUID.test(invId)) {
    const inv = await one<any>(tx, `SELECT id, business_id FROM invoices WHERE id = $1`, [invId]);
    if (inv && (!p.notes.businessId || p.notes.businessId === inv.business_id)) {
      await tx.query(
        `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise, status)
         VALUES ($1,$2,$3,$4,$5,'created') ON CONFLICT (gateway, gateway_order_id) DO NOTHING`,
        [inv.business_id, inv.id, gatewayName, p.orderId, p.amountPaise],
      );
      logger.warn({ invoiceId: invId, gatewayOrderId: p.orderId }, 'payment matched to invoice by signed notes; order row recreated');
      return one<any>(
        tx,
        `SELECT id, invoice_id, business_id, amount_paise FROM payment_orders WHERE gateway = $1 AND gateway_order_id = $2`,
        [gatewayName, p.orderId],
      );
    }
  }
  return null;
}

/**
 * The only code path that moves money onto an invoice. Called from a verified webhook or from
 * reconciliation (gateway API). UNIQUE(gateway, gateway_payment_id) guarantees a payment is counted once.
 * The invoice row is locked first so concurrent payments and refunds for one invoice serialize.
 * Payments that do not fit (wrong currency, notes pointing at another invoice, cancelled invoice) are stored
 * as 'mismatch' for an operator / refund, never added to the invoice.
 */
export async function recordCapturedPayment(
  tx: Tx,
  gatewayName: string,
  p: GatewayPayment,
  source: 'webhook' | 'reconciliation',
): Promise<RecordResult> {
  if (p.status !== 'captured') return 'not_captured';
  if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) throw new Error('invalid payment amount');
  const order = await resolveOrder(tx, gatewayName, p);
  if (!order) return 'unknown_order';
  const inv = await one<any>(
    tx,
    `SELECT id, total_paise, amount_paid_paise, amount_received_by_owner_paise, status, sent_at FROM invoices WHERE id = $1 FOR UPDATE`,
    [order.invoice_id],
  );
  if (!inv) return 'unknown_order';

  let mismatch: string | null = null;
  if (p.currency && p.currency !== 'INR') mismatch = `currency ${p.currency}`;
  else if (p.notes.invoiceId && p.notes.invoiceId !== inv.id) mismatch = 'notes.invoiceId does not match the order';
  else if (inv.status === 'void') mismatch = 'invoice is cancelled';

  const overpaid = !mismatch && inv.amount_paid_paise + inv.amount_received_by_owner_paise + p.amountPaise > inv.total_paise;
  const ins = await one<{ id: string }>(
    tx,
    `INSERT INTO payments (business_id, invoice_id, order_id, gateway, gateway_payment_id, amount_paise, method,
       source, overpaid, captured_at, currency, status, mismatch_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (gateway, gateway_payment_id) DO NOTHING RETURNING id`,
    [
      order.business_id,
      inv.id,
      order.id,
      gatewayName,
      p.id,
      p.amountPaise,
      p.method,
      source,
      overpaid,
      p.createdAt,
      p.currency || 'INR',
      mismatch ? 'mismatch' : 'captured',
      mismatch,
    ],
  );
  if (!ins) return 'duplicate_payment';
  if (mismatch) {
    paymentAnomalies.inc({ kind: 'mismatch' });
    logger.error({ gatewayPaymentId: p.id, invoiceId: inv.id, reason: mismatch }, 'payment mismatch: recorded, not applied');
    return 'mismatch';
  }
  const newPaid = inv.amount_paid_paise + p.amountPaise;
  const status = settlementStatus({
    current: inv.status,
    totalPaise: inv.total_paise,
    gatewayPaise: newPaid,
    ownerPaise: inv.amount_received_by_owner_paise,
    sentAt: inv.sent_at,
  });
  await tx.query(
    `UPDATE invoices SET amount_paid_paise = $2, status = $3,
            paid_at = CASE WHEN $3 = 'paid' THEN COALESCE(paid_at, now()) ELSE paid_at END
     WHERE id = $1`,
    [inv.id, newPaid, status],
  );
  const orderPaid = await one<{ s: number }>(
    tx,
    `SELECT COALESCE(sum(amount_paise),0)::bigint AS s FROM payments WHERE order_id = $1 AND status = 'captured'`,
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

export type RefundResult = 'refund_recorded' | 'duplicate_refund' | 'unknown_payment';

/**
 * Refunds (and lost disputes) are negative adjustments through the same locked path:
 * amount_paid goes down and status goes back to partially_paid / sent / issued.
 */
export async function recordRefund(
  tx: Tx,
  gatewayName: string,
  r: GatewayRefund,
  source: 'webhook' | 'reconciliation',
): Promise<RefundResult> {
  if (!Number.isInteger(r.amountPaise) || r.amountPaise <= 0) throw new Error('invalid refund amount');
  const pay = await one<any>(
    tx,
    `SELECT id, invoice_id, business_id, status FROM payments WHERE gateway = $1 AND gateway_payment_id = $2`,
    [gatewayName, r.paymentId],
  );
  if (!pay) return 'unknown_payment';
  const inv = await one<any>(
    tx,
    `SELECT id, total_paise, amount_paid_paise, amount_received_by_owner_paise, status, sent_at FROM invoices WHERE id = $1 FOR UPDATE`,
    [pay.invoice_id],
  );
  const ins = await one<{ id: string }>(
    tx,
    `INSERT INTO refunds (business_id, invoice_id, payment_id, gateway, gateway_refund_id, amount_paise, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (gateway, gateway_refund_id) DO NOTHING RETURNING id`,
    [pay.business_id, pay.invoice_id, pay.id, gatewayName, r.id, r.amountPaise, source],
  );
  if (!ins) return 'duplicate_refund';
  await tx.query(`UPDATE payments SET refunded_paise = refunded_paise + $2 WHERE id = $1`, [pay.id, r.amountPaise]);
  if (pay.status === 'captured' && inv.status !== 'void') {
    const newPaid = Math.max(0, inv.amount_paid_paise - r.amountPaise);
    const status = settlementStatus({
      current: inv.status,
      totalPaise: inv.total_paise,
      gatewayPaise: newPaid,
      ownerPaise: inv.amount_received_by_owner_paise,
      sentAt: inv.sent_at,
    });
    await tx.query(
      `UPDATE invoices SET amount_paid_paise = $2, status = $3, paid_at = CASE WHEN $3 = 'paid' THEN paid_at ELSE NULL END WHERE id = $1`,
      [inv.id, newPaid, status],
    );
  }
  await writeOutbox(tx, {
    businessId: pay.business_id,
    topic: 'payment.refunded',
    aggregateId: inv.id,
    payload: { refundId: ins.id, amountPaise: r.amountPaise, source },
  });
  return 'refund_recorded';
}

async function recordDispute(tx: Tx, gatewayName: string, d: GatewayDispute, type: string) {
  await tx.query(
    `INSERT INTO payment_disputes (gateway, gateway_dispute_id, gateway_payment_id, amount_paise, status)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (gateway, gateway_dispute_id) DO UPDATE SET status = EXCLUDED.status`,
    [gatewayName, d.id, d.paymentId, d.amountPaise, d.status || type],
  );
  paymentAnomalies.inc({ kind: 'dispute' });
  logger.warn({ disputeId: d.id, paymentId: d.paymentId, type }, 'payment dispute');
  // A lost dispute takes the money back: same path as a refund.
  if (type === 'payment.dispute.lost') {
    return recordRefund(tx, gatewayName, { id: `dispute:${d.id}`, paymentId: d.paymentId, amountPaise: d.amountPaise, currency: 'INR', createdAt: new Date() }, 'webhook');
  }
  return 'dispute_recorded';
}

class RetryLater extends Error {}

/**
 * Webhook entry point. Signature is verified over the raw body before anything is stored.
 * payment_events UNIQUE(gateway, event_id) turns redeliveries into no-ops; payments UNIQUE(gateway_payment_id)
 * covers different events about the same payment (payment.captured + order.paid) and reconciliation.
 * Only "captured" moves money; "authorized" is never treated as paid.
 * If the payment (or refunded payment) cannot be matched yet, the event is NOT consumed: we answer 503 so the
 * gateway retries, and the anomaly counter fires an alert.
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
  let result: string;
  try {
    result = await withTx(db, async (tx) => {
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
      } else if ((event.type === 'refund.processed' || event.type === 'refund.created') && event.refund) {
        r = await recordRefund(tx, gateway.name, event.refund, 'webhook');
      } else if (event.type.startsWith('payment.dispute.') && event.dispute) {
        r = await recordDispute(tx, gateway.name, event.dispute, event.type);
      }
      if (r === 'unknown_order' || r === 'unknown_payment') throw new RetryLater(r);
      await tx.query(`UPDATE payment_events SET result = $3 WHERE gateway = $1 AND event_id = $2`, [
        gateway.name,
        event.eventId,
        r,
      ]);
      return r;
    });
  } catch (err) {
    if (err instanceof RetryLater) {
      paymentAnomalies.inc({ kind: err.message });
      webhookTotal.inc({ gateway: gateway.name, result: err.message });
      logger.error({ gateway: gateway.name, eventId: event.eventId, type: event.type, result: err.message }, 'webhook not matched; asking gateway to retry');
      return { status: 503, result: err.message };
    }
    throw err;
  }
  webhookTotal.inc({ gateway: gateway.name, result });
  return { status: 200, result };
}

/**
 * Reconciliation: ask the gateway which payments it captured (and refunds it processed) in the window and
 * record any we missed (lost webhook, endpoint down). Same record functions, so it cannot double count.
 */
export async function reconcile(db: Db, gateway: PaymentGateway, window: { from: Date; to: Date }) {
  const payments = await gateway.listPayments(window.from, window.to);
  const counts = { checked: payments.length, recorded: 0, duplicate: 0, unknownOrder: 0, notCaptured: 0, mismatch: 0, refundsChecked: 0, refundsRecorded: 0 };
  for (const p of payments) {
    const r = await withTx(db, (tx) => recordCapturedPayment(tx, gateway.name, p, 'reconciliation'));
    if (r === 'recorded') counts.recorded++;
    else if (r === 'duplicate_payment') counts.duplicate++;
    else if (r === 'unknown_order') counts.unknownOrder++;
    else if (r === 'mismatch') counts.mismatch++;
    else counts.notCaptured++;
  }
  const refunds = await gateway.listRefunds(window.from, window.to);
  counts.refundsChecked = refunds.length;
  for (const rf of refunds) {
    const r = await withTx(db, (tx) => recordRefund(tx, gateway.name, rf, 'reconciliation'));
    if (r === 'refund_recorded') counts.refundsRecorded++;
  }
  if (counts.unknownOrder > 0) {
    paymentAnomalies.inc({ kind: 'unknown_order' }, counts.unknownOrder);
    logger.error({ unknownOrder: counts.unknownOrder }, 'reconciliation found gateway payments with no matching order');
  }
  return counts;
}

/**
 * Watermark-driven reconciliation: covers (reconciled_until - overlap) .. now and advances the watermark only
 * when the run succeeds, so an outage of any length is caught up on the next successful run.
 */
export async function reconcileFromWatermark(
  db: Db,
  gateway: PaymentGateway,
  opts: { overlapMs?: number; initialLookbackMs?: number; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const overlap = opts.overlapMs ?? 15 * 60_000;
  const row = await one<{ reconciled_until: Date }>(db, `SELECT reconciled_until FROM reconciliation_state WHERE gateway = $1`, [gateway.name]);
  const from = new Date((row ? new Date(row.reconciled_until).getTime() : now.getTime() - (opts.initialLookbackMs ?? 2 * 86_400_000)) - overlap);
  try {
    const counts = await reconcile(db, gateway, { from, to: now });
    await db.query(
      `INSERT INTO reconciliation_state (gateway, reconciled_until, last_success_at, last_error, updated_at)
       VALUES ($1, $2, now(), NULL, now())
       ON CONFLICT (gateway) DO UPDATE SET reconciled_until = GREATEST(reconciliation_state.reconciled_until, EXCLUDED.reconciled_until),
         last_success_at = now(), last_error = NULL, updated_at = now()`,
      [gateway.name, now],
    );
    return { from: from.toISOString(), to: now.toISOString(), ...counts };
  } catch (err: any) {
    await db.query(
      `INSERT INTO reconciliation_state (gateway, reconciled_until, last_error, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (gateway) DO UPDATE SET last_error = EXCLUDED.last_error, updated_at = now()`,
      [gateway.name, from, String(err?.message ?? err).slice(0, 500)],
    );
    throw err;
  }
}

export async function paymentsForInvoice(db: Db, invoiceId: string) {
  return many(
    db,
    `SELECT id, amount_paise, method, source, captured_at, gateway_payment_id, overpaid, status, mismatch_reason, refunded_paise
     FROM payments WHERE invoice_id = $1 ORDER BY captured_at`,
    [invoiceId],
  );
}

/**
 * Money the owner received outside the gateway (cash, UPI to their own VPA, bank transfer).
 * It is never "paid" (directive 4): it can only make an invoice "received" ("Received (recorded by owner)").
 * Every record is audited in events with who recorded it.
 */
export async function recordOwnerReceipt(
  db: Db,
  args: {
    businessId: string;
    userId: string | null;
    invoiceId: string;
    amountPaise: number;
    method: 'cash' | 'upi' | 'bank';
    receivedOn: string;
    note?: string | null;
  },
) {
  return withTx(db, async (tx) => {
    const inv = await one<any>(
      tx,
      `SELECT id, status, total_paise, amount_paid_paise, amount_received_by_owner_paise, sent_at FROM invoices
       WHERE id = $1 AND business_id = $2 FOR UPDATE`,
      [args.invoiceId, args.businessId],
    );
    if (!inv) throw notFound('Invoice');
    if (inv.status === 'void') throw new AppError(409, 'invoice_cancelled', 'This invoice was cancelled.');
    const due = inv.total_paise - inv.amount_paid_paise - inv.amount_received_by_owner_paise;
    if (due <= 0) throw new AppError(409, 'nothing_due', 'Nothing is due on this invoice.');
    if (args.amountPaise > due) {
      throw new AppError(400, 'amount_exceeds_due', `That is more than the ${(due / 100).toFixed(2)} still due.`);
    }
    const r = await one<{ id: string }>(
      tx,
      `INSERT INTO owner_receipts (business_id, invoice_id, amount_paise, method, received_on, note, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [args.businessId, inv.id, args.amountPaise, args.method, args.receivedOn, args.note ?? null, args.userId],
    );
    const owner = inv.amount_received_by_owner_paise + args.amountPaise;
    const status = settlementStatus({
      current: inv.status,
      totalPaise: inv.total_paise,
      gatewayPaise: inv.amount_paid_paise,
      ownerPaise: owner,
      sentAt: inv.sent_at,
    });
    await tx.query(`UPDATE invoices SET amount_received_by_owner_paise = $2, status = $3 WHERE id = $1`, [inv.id, owner, status]);
    await track(tx, {
      businessId: args.businessId,
      userId: args.userId,
      name: 'owner_receipt_recorded',
      props: { invoiceId: inv.id, receiptId: r!.id, amountPaise: args.amountPaise, method: args.method, receivedOn: args.receivedOn },
    });
    return { receiptId: r!.id, status };
  });
}

export async function ownerReceiptsForInvoice(db: Db, invoiceId: string) {
  return many(
    db,
    `SELECT id, amount_paise, method, received_on, note, created_at FROM owner_receipts WHERE invoice_id = $1 ORDER BY received_on, created_at`,
    [invoiceId],
  );
}
