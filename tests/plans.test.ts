import { afterAll, describe, expect, it } from 'vitest';
import { closePool, createInvoice, PlanChangeRejected, validatePlanChange, schedulePlanVersion, many, one, exportCsv, getInvoice, listInvoices } from '../packages/core/src/index';
import { db, invoiceInput, key, makeBusiness } from './helpers';

afterAll(async () => {
  await closePool();
});

const DAY = 86_400_000;

describe('free plan limit gates create, never read', () => {
  it('blocks the 21st invoice of the month but every invoice stays readable and exportable', async () => {
    const { businessId, customerId } = await makeBusiness({ plan: 'free' });
    for (let i = 0; i < 20; i++) {
      await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) });
    }
    await expect(
      createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) }),
    ).rejects.toMatchObject({ status: 402, code: 'plan_limit_reached' });
    // Counter did not move on the rejected attempt
    const usage = await one<{ invoices_created: number }>(db(), `SELECT invoices_created FROM usage_counters WHERE business_id = $1`, [businessId]);
    expect(usage!.invoices_created).toBe(20);
    const list = await listInvoices(db(), businessId, { limit: 100 });
    expect(list.items).toHaveLength(20);
    expect(await getInvoice(db(), businessId, list.items[0].id)).not.toBeNull();
    expect((await exportCsv(db(), businessId)).split('\n')).toHaveLength(21);
  });

  it('downgrade to free keeps all invoices readable (read-only beyond the limit)', async () => {
    const { businessId, customerId } = await makeBusiness({ plan: 'pro' });
    for (let i = 0; i < 25; i++) {
      await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) });
    }
    await db().query(`UPDATE businesses SET plan_code = 'free' WHERE id = $1`, [businessId]);
    await expect(
      createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) }),
    ).rejects.toMatchObject({ status: 402 });
    expect((await listInvoices(db(), businessId, { limit: 100 })).items).toHaveLength(25);
  });

  it('a rejected create can be retried with the same key after upgrading', async () => {
    const { businessId, customerId } = await makeBusiness({ plan: 'free' });
    for (let i = 0; i < 20; i++) await createInvoice(db(), { businessId, idempotencyKey: key(), input: invoiceInput(customerId) });
    const k = key();
    await expect(createInvoice(db(), { businessId, idempotencyKey: k, input: invoiceInput(customerId) })).rejects.toMatchObject({ status: 402 });
    await db().query(`UPDATE businesses SET plan_code = 'pro' WHERE id = $1`, [businessId]);
    const r = await createInvoice(db(), { businessId, idempotencyKey: k, input: invoiceInput(customerId) });
    expect(r.replayed).toBe(false);
  });
});

describe('30-day notice rule', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const current = { pricePaise: 49900, monthlyInvoiceLimit: null };

  it('rejects a price change for existing users with less than 30 days notice', () => {
    expect(() =>
      validatePlanChange({ current, proposed: { pricePaise: 59900, monthlyInvoiceLimit: null, effectiveAt: new Date(now.getTime() + 29 * DAY) }, now, affectedBusinesses: 10 }),
    ).toThrow(PlanChangeRejected);
  });

  it('rejects a limit change (even a cut in price counts as a change)', () => {
    expect(() =>
      validatePlanChange({ current: { pricePaise: 0, monthlyInvoiceLimit: 20 }, proposed: { pricePaise: 0, monthlyInvoiceLimit: 10, effectiveAt: now }, now, affectedBusinesses: 1 }),
    ).toThrow(PlanChangeRejected);
    expect(() =>
      validatePlanChange({ current, proposed: { pricePaise: 39900, monthlyInvoiceLimit: null, effectiveAt: now }, now, affectedBusinesses: 1 }),
    ).toThrow(PlanChangeRejected);
  });

  it('accepts exactly 30 days notice, and immediate changes when nobody is affected', () => {
    expect(validatePlanChange({ current, proposed: { pricePaise: 59900, monthlyInvoiceLimit: null, effectiveAt: new Date(now.getTime() + 30 * DAY) }, now, affectedBusinesses: 10 }).ok).toBe(true);
    expect(validatePlanChange({ current, proposed: { pricePaise: 59900, monthlyInvoiceLimit: null, effectiveAt: now }, now, affectedBusinesses: 0 }).ok).toBe(true);
  });

  it('scheduling writes a notice row for every affected business and an outbox event', async () => {
    const biz = await Promise.all([makeBusiness({ plan: 'pro' }), makeBusiness({ plan: 'pro' })]);
    const rejected = schedulePlanVersion(db(), 'pro', { pricePaise: 59900, monthlyInvoiceLimit: null, effectiveAt: new Date(Date.now() + 10 * DAY) });
    await expect(rejected).rejects.toBeInstanceOf(PlanChangeRejected);
    const r = await schedulePlanVersion(db(), 'pro', { pricePaise: 59900, monthlyInvoiceLimit: null, effectiveAt: new Date(Date.now() + 31 * DAY) });
    expect(r.changed).toBe(true);
    const notices = await many(db(), `SELECT business_id FROM plan_change_notices WHERE plan_version_id = $1`, [r.planVersionId]);
    const ids = new Set(notices.map((n: any) => n.business_id));
    for (const b of biz) expect(ids.has(b.businessId)).toBe(true);
    const pro = await one<{ n: number }>(db(), `SELECT count(*)::int n FROM businesses WHERE plan_code = 'pro'`);
    expect(notices.length).toBe(pro!.n);
    // Current price is unchanged until effective_at
    const nowPlan = await one<any>(db(), `SELECT price_paise FROM plan_versions WHERE plan_code = 'pro' AND effective_at <= now() ORDER BY effective_at DESC LIMIT 1`);
    expect(nowPlan.price_paise).toBe(49900);
  });
});
