import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  closePool,
  createCheckout,
  createInvoice,
  dashboard,
  getGateway,
  many,
  one,
  pdfDataFor,
  recordCapturedPayment,
  recordOwnerReceipt,
  sendInvoice,
  settlementStatus,
  signPublicToken,
  withTx,
  cancelInvoice,
} from '../packages/core/src/index';
import { computeInvoice, documentTitle, documentTypeFor, isValidGstin, gstinCheckDigit } from '../packages/shared/src/index';
import { db, invoiceInput, key, makeBusiness } from './helpers';

afterAll(async () => {
  await closePool();
});

const lines18 = [{ description: 'Detergent 5 kg', hsn: '3402', quantity: 2, unitPricePaise: 50000, gstRateBp: 1800 }];

describe('GST document type', () => {
  it('a business with no GSTIN issues a Bill of Supply: no CGST/SGST/IGST and no tax in the total', async () => {
    const { businessId, customerId } = await makeBusiness({ gstin: null });
    const { invoice } = await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId, { lines: lines18 }) });
    expect(invoice.documentType).toBe('bill_of_supply');
    expect([invoice.cgstPaise, invoice.sgstPaise, invoice.igstPaise]).toEqual([0, 0, 0]);
    expect(invoice.totalPaise).toBe(100000);
    const stored = await many<any>(db(), `SELECT gst_rate_bp, cgst_paise, sgst_paise, igst_paise FROM invoice_lines WHERE invoice_id = $1`, [invoice.id]);
    expect(stored.every((l) => l.gst_rate_bp === 0 && l.cgst_paise + l.sgst_paise + l.igst_paise === 0)).toBe(true);
    const pdf = await pdfDataFor(db(), invoice.id);
    expect(pdf!.data.documentType).toBe('bill_of_supply');
    expect(documentTitle(pdf!.data.documentType!)).toBe('BILL OF SUPPLY');
    expect(pdf!.data.business.gstin).toBeNull();
  });

  it('a business with a GSTIN issues a Tax Invoice with CGST+SGST (same state) or IGST (other state)', async () => {
    const same = await makeBusiness();
    const a = await createInvoice(db(), { businessId: same.businessId, idempotencyKey: key(), input: invoiceInput(same.customerId, { lines: lines18 }) });
    expect(a.invoice.documentType).toBe('tax_invoice');
    expect([a.invoice.cgstPaise, a.invoice.sgstPaise, a.invoice.igstPaise]).toEqual([9000, 9000, 0]);
    const pdf = await pdfDataFor(db(), a.invoice.id);
    expect(documentTitle(pdf!.data.documentType!)).toBe('TAX INVOICE');
    expect(pdf!.data.business.gstin).toBe('27ABCDE1234F1Z0');
    const other = await one<{ id: string }>(
      db(),
      `INSERT INTO customers (business_id, name, state_code, gstin) VALUES ($1, 'KA buyer', '29', '29ABCDE1234F1ZW') RETURNING id`,
      [same.businessId],
    );
    const b = await createInvoice(db(), { businessId: same.businessId, idempotencyKey: key(), input: invoiceInput(other!.id, { lines: lines18 }) });
    expect([b.invoice.cgstPaise, b.invoice.sgstPaise, b.invoice.igstPaise]).toEqual([0, 0, 18000]);
    expect(b.invoice.customer.gstin).toBe('29ABCDE1234F1ZW');
  });

  it('pure helpers: document type from GSTIN, computeInvoice zeroes GST for a bill of supply, GSTIN check digit', () => {
    expect(documentTypeFor(null)).toBe('bill_of_supply');
    expect(documentTypeFor('  ')).toBe('bill_of_supply');
    expect(documentTypeFor('27ABCDE1234F1Z0')).toBe('tax_invoice');
    const c = computeInvoice(lines18, '27', '29', 'bill_of_supply');
    expect(c.taxPaise).toBe(0);
    expect(c.totalPaise).toBe(c.subtotalPaise);
    expect(isValidGstin('27AAPFU0939F1ZV')).toBe(true); // widely published example
    expect(isValidGstin('27AAPFU0939F1ZW')).toBe(false);
    expect(gstinCheckDigit('27ABCDE1234F1Z')).toBe('0');
  });
});

describe('owner-recorded receipts (cash / UPI / bank) are never "paid"', () => {
  it('settlementStatus keeps gateway "paid" and owner "received" apart', () => {
    const base = { current: 'sent' as const, totalPaise: 1000, sentAt: new Date() };
    expect(settlementStatus({ ...base, gatewayPaise: 1000, ownerPaise: 0 })).toBe('paid');
    expect(settlementStatus({ ...base, gatewayPaise: 0, ownerPaise: 1000 })).toBe('received');
    expect(settlementStatus({ ...base, gatewayPaise: 400, ownerPaise: 600 })).toBe('received');
    expect(settlementStatus({ ...base, gatewayPaise: 0, ownerPaise: 300 })).toBe('partially_paid');
    expect(settlementStatus({ ...base, gatewayPaise: 0, ownerPaise: 0, sentAt: null })).toBe('issued');
  });

  it('cash then UPI cover the invoice -> "received", amounts kept separate, audited, and no longer collectable', async () => {
    const { businessId, customerId } = await makeBusiness();
    const { invoice } = await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) });
    await sendInvoice(db(), { businessId, invoiceId: invoice.id, channels: ['link'] });
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const r1 = await recordOwnerReceipt(db(), { businessId, userId: null, invoiceId: invoice.id, amountPaise: 10000, method: 'cash', receivedOn: today, note: 'counter' });
    expect(r1.status).toBe('partially_paid');
    await expect(
      recordOwnerReceipt(db(), { businessId, userId: null, invoiceId: invoice.id, amountPaise: invoice.totalPaise, method: 'upi', receivedOn: today }),
    ).rejects.toMatchObject({ status: 400, code: 'amount_exceeds_due' });
    const r2 = await recordOwnerReceipt(db(), { businessId, userId: null, invoiceId: invoice.id, amountPaise: invoice.totalPaise - 10000, method: 'upi', receivedOn: today });
    expect(r2.status).toBe('received');
    const row = await one<any>(db(), `SELECT status, amount_paid_paise, amount_received_by_owner_paise, paid_at FROM invoices WHERE id = $1`, [invoice.id]);
    expect(row).toMatchObject({ status: 'received', amount_paid_paise: 0, amount_received_by_owner_paise: invoice.totalPaise, paid_at: null });
    const audit = await many(db(), `SELECT props FROM events WHERE business_id = $1 AND name = 'owner_receipt_recorded'`, [businessId]);
    expect(audit).toHaveLength(2);
    await expect(createCheckout(db(), getGateway(), signPublicToken(invoice.id))).rejects.toMatchObject({ status: 409 });
    await expect(cancelInvoice(db(), { businessId, invoiceId: invoice.id, reason: 'oops' })).rejects.toMatchObject({ status: 409 });
    const d = await dashboard(db(), businessId);
    expect(d.toCollectPaise).toBe(0);
    expect(d.recordedByOwnerThisMonthPaise).toBe(invoice.totalPaise);
    expect(d.collectedThisMonthPaise).toBe(0); // gateway collections are counted separately
  });

  it('a gateway payment that covers the total still makes it "paid"; part gateway + part owner is "received"', async () => {
    const { businessId, customerId } = await makeBusiness();
    const mk = async () => (await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) })).invoice;
    const pay = async (invoiceId: string, amount: number) => {
      const orderId = `order_${randomUUID().slice(0, 10)}`;
      await db().query(`INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,'mock',$3,$4)`, [businessId, invoiceId, orderId, amount]);
      await withTx(db(), (tx) =>
        recordCapturedPayment(tx, 'mock', { id: `pay_${randomUUID().slice(0, 10)}`, orderId, amountPaise: amount, currency: 'INR', status: 'captured', method: 'upi', notes: {}, createdAt: new Date() }, 'webhook'),
      );
    };
    const a = await mk();
    await pay(a.id, a.totalPaise);
    expect((await one<any>(db(), `SELECT status FROM invoices WHERE id = $1`, [a.id])).status).toBe('paid');
    const b = await mk();
    await pay(b.id, 5000);
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const r = await recordOwnerReceipt(db(), { businessId, userId: null, invoiceId: b.id, amountPaise: b.totalPaise - 5000, method: 'bank', receivedOn: today });
    expect(r.status).toBe('received');
  });
});

describe('dashboard: to collect vs not sent yet', () => {
  it('never-sent invoices are not counted as "to collect"', async () => {
    const { businessId, customerId } = await makeBusiness();
    const a = (await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) })).invoice;
    const b = (await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) })).invoice;
    await sendInvoice(db(), { businessId, invoiceId: a.id, channels: ['whatsapp'] });
    const d = await dashboard(db(), businessId);
    expect(d.toCollectCount).toBe(1);
    expect(d.toCollectPaise).toBe(a.totalPaise);
    expect(d.notSentCount).toBe(1);
    expect(d.notSentPaise).toBe(b.totalPaise);
  });
});

describe('tenant purge (used once to clean the live demo)', () => {
  it('purge_business removes the business and every row that belongs to it, and queues its file cleanup', async () => {
    const { businessId, customerId } = await makeBusiness();
    const { invoice } = await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) });
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await recordOwnerReceipt(db(), { businessId, userId: null, invoiceId: invoice.id, amountPaise: 100, method: 'cash', receivedOn: today });
    await db().query(`INSERT INTO invoice_drafts (id, business_id, data) VALUES ($1, $2, '{}')`, [randomUUID(), businessId]);
    await db().query(`SELECT purge_business($1)`, [businessId]);
    for (const t of ['invoices', 'invoice_lines', 'customers', 'owner_receipts', 'invoice_drafts', 'outbox', 'events', 'invoice_counters', 'usage_counters']) {
      const r = await one<{ n: number }>(db(), `SELECT count(*)::int AS n FROM ${t} WHERE business_id = $1`, [businessId]);
      expect(r!.n, t).toBe(0);
    }
    expect(await one(db(), `SELECT 1 FROM businesses WHERE id = $1`, [businessId])).toBeNull();
    expect(await one(db(), `SELECT 1 FROM jobs WHERE kind = 'storage.purge_tenant' AND payload->>'businessId' = $1`, [businessId])).not.toBeNull();
    // Immutability triggers are back on after the purge.
    await expect(db().query(`DELETE FROM invoices WHERE id = (SELECT id FROM invoices LIMIT 1)`)).rejects.toThrow(/cannot be deleted/);
    // Safe to re-run.
    await db().query(`SELECT purge_business($1)`, [businessId]);
  });
});
