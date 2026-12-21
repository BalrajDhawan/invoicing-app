import { afterAll, describe, expect, it } from 'vitest';
import { closePool, createInvoice, getInvoice, listInvoices, many, one, AppError } from '../packages/core/src/index';
import { db, invoiceInput, key, makeBusiness } from './helpers';

afterAll(async () => {
  await closePool();
});

describe('idempotent create', () => {
  it('20 concurrent requests with the same key and body create exactly one invoice', async () => {
    const { businessId, customerId } = await makeBusiness();
    const k = key();
    const input = invoiceInput(customerId);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => createInvoice(db(), { businessId, idempotencyKey: k, input })),
    );
    const ids = new Set(results.map((r) => r.invoice.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    const count = await one<{ n: number }>(db(), `SELECT count(*)::int n FROM invoices WHERE business_id = $1`, [businessId]);
    expect(count!.n).toBe(1);
    const counter = await one<{ last_seq: number }>(db(), `SELECT last_seq FROM invoice_counters WHERE business_id = $1`, [businessId]);
    expect(counter!.last_seq).toBe(1);
  });

  it('same key with a different body returns 409 and creates nothing', async () => {
    const { businessId, customerId } = await makeBusiness();
    const k = key();
    await createInvoice(db(), { businessId, idempotencyKey: k, input: invoiceInput(customerId) });
    const other = invoiceInput(customerId, {
      lines: [{ description: 'Widget', quantity: 3, unitPricePaise: 10000, gstRateBp: 1800 }],
    });
    await expect(createInvoice(db(), { businessId, idempotencyKey: k, input: other })).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_key_reused',
    });
    const count = await one<{ n: number }>(db(), `SELECT count(*)::int n FROM invoices WHERE business_id = $1`, [businessId]);
    expect(count!.n).toBe(1);
  });

  it('keys are scoped per business', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const k = key();
    const ra = await createInvoice(db(), { businessId: a.businessId, idempotencyKey: k, input: invoiceInput(a.customerId) });
    const rb = await createInvoice(db(), { businessId: b.businessId, idempotencyKey: k, input: invoiceInput(b.customerId) });
    expect(ra.invoice.id).not.toBe(rb.invoice.id);
    expect(rb.replayed).toBe(false);
  });
});

describe('gapless numbering', () => {
  it('100 concurrent creates, with forced rollbacks after numbering, produce 1..N with no gaps', async () => {
    const { businessId, customerId } = await makeBusiness();
    const jobs = Array.from({ length: 120 }, (_, i) =>
      createInvoice(db(), {
        businessId,
        idempotencyKey: key(),
        // every 6th request fails inside the transaction after it took a number
        input: invoiceInput(customerId, { notes: i % 6 === 0 ? 'FAIL_AFTER_NUMBER' : `ok ${i}` }),
      }).then(
        () => 'ok',
        () => 'failed',
      ),
    );
    const outcomes = await Promise.all(jobs);
    const ok = outcomes.filter((o) => o === 'ok').length;
    expect(ok).toBe(100);
    const rows = await many<{ seq: number; number: string }>(
      db(),
      `SELECT seq, number FROM invoices WHERE business_id = $1 ORDER BY seq`,
      [businessId],
    );
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(new Set(rows.map((r) => r.number)).size).toBe(100);
    expect(rows.every((r) => r.number.length <= 16)).toBe(true);
  });

  it('two businesses number independently', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    await Promise.all([
      ...Array.from({ length: 10 }, () => createInvoice(db(), { businessId: a.businessId, idempotencyKey: key(), input: invoiceInput(a.customerId) })),
      ...Array.from({ length: 10 }, () => createInvoice(db(), { businessId: b.businessId, idempotencyKey: key(), input: invoiceInput(b.customerId) })),
    ]);
    for (const biz of [a, b]) {
      const seqs = await many<{ seq: number }>(db(), `SELECT seq FROM invoices WHERE business_id = $1 ORDER BY seq`, [biz.businessId]);
      expect(seqs.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
  });
});

describe('tenant isolation and immutability', () => {
  it('cannot create an invoice for another business customer, or read another business invoice', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    await expect(
      createInvoice(db(), { businessId: a.businessId, idempotencyKey: key(), input: invoiceInput(b.customerId) }),
    ).rejects.toBeInstanceOf(AppError);
    const rb = await createInvoice(db(), { businessId: b.businessId, idempotencyKey: key(), input: invoiceInput(b.customerId) });
    expect(await getInvoice(db(), a.businessId, rb.invoice.id)).toBeNull();
    expect((await listInvoices(db(), a.businessId, {})).items.find((i) => i.id === rb.invoice.id)).toBeUndefined();
  });

  it('issued invoices cannot be edited in the database', async () => {
    const a = await makeBusiness();
    const r = await createInvoice(db(), { businessId: a.businessId, idempotencyKey: key(), input: invoiceInput(a.customerId) });
    await expect(db().query(`UPDATE invoices SET total_paise = 1 WHERE id = $1`, [r.invoice.id])).rejects.toThrow(/immutable/);
  });

  it('create writes an outbox row in the same transaction and never waits for the PDF', async () => {
    const a = await makeBusiness();
    const r = await createInvoice(db(), { businessId: a.businessId, idempotencyKey: key(), input: invoiceInput(a.customerId) });
    expect(r.invoice.pdfStatus).toBe('pending');
    const ob = await one(db(), `SELECT topic FROM outbox WHERE aggregate_id = $1`, [r.invoice.id]);
    expect(ob).toMatchObject({ topic: 'invoice.created' });
  });
});
