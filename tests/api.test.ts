import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../apps/api/src/server';
import { closePool } from '../packages/core/src/index';

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildServer({ logger: false });
});
afterAll(async () => {
  await app.close();
  await closePool();
});

async function signup() {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/signup',
    payload: { email: `t${Date.now()}${Math.random()}@example.com`, password: 'password123', businessName: 'HTTP Test', stateCode: '27' },
  });
  expect(res.statusCode).toBe(201);
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  return { cookie, businessId: res.json().businessId as string };
}

async function newCustomer(cookie: string, body: Record<string, unknown> = { name: 'Real Customer', phone: '9876543210', stateCode: '27' }) {
  const r = await app.inject({ method: 'POST', url: '/customers', headers: { cookie }, payload: body });
  return r;
}
const customerId = async (cookie: string) => (await newCustomer(cookie)).json().id as string;

describe('HTTP API', () => {
  it('requires a session and an Idempotency-Key', async () => {
    expect((await app.inject({ method: 'GET', url: '/invoices' })).statusCode).toBe(401);
    const { cookie } = await signup();
    const cust = { id: await customerId(cookie) };
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { cookie },
      payload: { customerId: cust.id, lines: [{ description: 'x', quantity: 1, unitPricePaise: 100, gstRateBp: 1800 }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('idempotency_key_required');
  });

  it('free plan: the 21st create gets 402, while list, detail, PDF route, export and the public page still work', async () => {
    const { cookie } = await signup(); // new signups are on the free plan (20/month)
    const cust = { id: await customerId(cookie) };
    const payload = { customerId: cust.id, lines: [{ description: 'x', quantity: 1, unitPricePaise: 100, gstRateBp: 1800 }] };
    let lastId = '';
    for (let i = 0; i < 20; i++) {
      const r = await app.inject({ method: 'POST', url: '/invoices', headers: { cookie, 'idempotency-key': `free-limit-${i}-${Date.now()}` }, payload });
      expect(r.statusCode).toBe(201);
      lastId = r.json().id;
    }
    const blocked = await app.inject({ method: 'POST', url: '/invoices', headers: { cookie, 'idempotency-key': `free-limit-21-${Date.now()}` }, payload });
    expect(blocked.statusCode).toBe(402);
    expect(blocked.json().error.message).toMatch(/existing invoices stay available/);

    expect((await app.inject({ method: 'GET', url: '/invoices?limit=100', headers: { cookie } })).json().items).toHaveLength(20);
    const detail = await app.inject({ method: 'GET', url: `/invoices/${lastId}`, headers: { cookie } });
    expect(detail.statusCode).toBe(200);
    const pdf = await app.inject({ method: 'GET', url: `/invoices/${lastId}/pdf`, headers: { cookie } });
    expect([200, 202]).toContain(pdf.statusCode); // 202 = still rendering (no worker in this test), never 402
    const csv = await app.inject({ method: 'GET', url: '/invoices/export.csv', headers: { cookie } });
    expect(csv.statusCode).toBe(200);
    expect(csv.body.split('\n')).toHaveLength(21);
    const token = detail.json().publicUrl.split('/i/')[1];
    expect((await app.inject({ method: 'GET', url: `/public/invoices/${token}` })).statusCode).toBe(200);
  });

  it('tenant isolation over HTTP: another business gets 404 for my invoice', async () => {
    const a = await signup();
    const b = await signup();
    const cust = { id: await customerId(a.cookie) };
    const r = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { cookie: a.cookie, 'idempotency-key': `iso-${Date.now()}` },
      payload: { customerId: cust.id, lines: [{ description: 'x', quantity: 1, unitPricePaise: 100, gstRateBp: 1800 }] },
    });
    expect((await app.inject({ method: 'GET', url: `/invoices/${r.json().id}`, headers: { cookie: b.cookie } })).statusCode).toBe(404);
  });

  it('a tampered public token is a 404', async () => {
    expect((await app.inject({ method: 'GET', url: '/public/invoices/AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB' })).statusCode).toBe(404);
  });

  it('admin plan change with less than 30 days notice is rejected with 422', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin/plans/free/versions',
      headers: { 'x-admin-token': 'dev-admin-token' },
      payload: { pricePaise: 0, monthlyInvoiceLimit: 10, effectiveAt: new Date(Date.now() + 7 * 86400000).toISOString() },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('notice_period_required');
  });

  const line = { description: 'x', quantity: 1, unitPricePaise: 100, gstRateBp: 1800 };
  const post = (cookie: string, payload: any, key = `k-${Math.random()}`) =>
    app.inject({ method: 'POST', url: '/invoices', headers: { cookie, 'idempotency-key': key }, payload });
  const isoDay = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);

  it('invoice dates: impossible, future, previous-FY, due-before-issue and out-of-order dates are 400, never 500', async () => {
    const { cookie } = await signup();
    const id = await customerId(cookie);
    for (const [payload, code] of [
      [{ issueDate: '2026-02-31' }, 'validation_failed'],
      [{ issueDate: isoDay(5) }, 'invalid_issue_date'],
      [{ issueDate: '2019-05-01' }, 'invalid_issue_date'],
      [{ issueDate: '2099-05-01' }, 'invalid_issue_date'],
      [{ issueDate: isoDay(0), dueDate: isoDay(-1) }, 'validation_failed'],
    ] as const) {
      const r = await post(cookie, { customerId: id, lines: [line], ...payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(400);
      expect(r.json().error.code).toBe(code);
    }
    expect((await post(cookie, { customerId: id, lines: [line], issueDate: isoDay(0) })).statusCode).toBe(201);
    const back = await post(cookie, { customerId: id, lines: [line], issueDate: isoDay(-1) });
    expect(back.statusCode).toBe(400);
    expect(back.json().error.code).toBe('issue_date_before_previous');
  });

  it('bad input is a 400: 4-decimal quantity, overflowing line, bad cursor', async () => {
    const { cookie } = await signup();
    const id = await customerId(cookie);
    expect((await post(cookie, { customerId: id, lines: [{ ...line, quantity: 0.0001 }] })).statusCode).toBe(400);
    expect((await post(cookie, { customerId: id, lines: [{ ...line, quantity: 1.0005 }] })).statusCode).toBe(400);
    expect((await post(cookie, { customerId: id, lines: [{ ...line, quantity: 1_000_000, unitPricePaise: 100_000_000_000 }] })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/invoices?before=garbage', headers: { cookie } })).statusCode).toBe(400);
  });

  it('customer GSTIN must match the state, and the state is derived from the GSTIN when omitted', async () => {
    const { cookie } = await signup();
    expect((await newCustomer(cookie, { name: 'X', gstin: '27ABCDE1234F1Z5', stateCode: '29' })).statusCode).toBe(400);
    const r = await newCustomer(cookie, { name: 'Y', gstin: '29ABCDE1234F1Z5' });
    expect(r.statusCode).toBe(201);
    expect(r.json().stateCode).toBe('29');
  });

  it('onboarding never creates an invoiceable sample customer; a flagged sample customer is rejected', async () => {
    const { cookie, businessId } = await signup();
    expect((await app.inject({ method: 'GET', url: '/customers', headers: { cookie } })).json().items).toHaveLength(0);
    const { getPool, one } = await import('../packages/core/src/index');
    const sample = await one<{ id: string }>(
      getPool(),
      `INSERT INTO customers (business_id, name, is_sample) VALUES ($1, 'Sample Customer', true) RETURNING id`,
      [businessId],
    );
    const r = await post(cookie, { customerId: sample!.id, lines: [line] });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('sample_customer');
  });

  it("an item id from another business is rejected", async () => {
    const a = await signup();
    const b = await signup();
    const bItem = (await app.inject({ method: 'GET', url: '/items', headers: { cookie: b.cookie } })).json().items[0];
    const r = await post(a.cookie, { customerId: await customerId(a.cookie), lines: [{ ...line, itemId: bItem.id }] });
    expect(r.statusCode).toBe(404);
  });

  it('create leaves the invoice "issued"; only a share marks it sent, and time-to-send is recorded once from server clocks', async () => {
    const { cookie } = await signup();
    const r = await post(cookie, { customerId: await customerId(cookie), lines: [line], formElapsedMs: 12_000 });
    expect(r.json().status).toBe('issued');
    const s1 = await app.inject({ method: 'POST', url: `/invoices/${r.json().id}/send`, headers: { cookie }, payload: { channels: ['whatsapp'] } });
    expect(s1.json().firstSend).toBe(true);
    expect(s1.json().createToSendMs).toBeGreaterThanOrEqual(12_000);
    expect(s1.json().createToSendMs).toBeLessThan(60_000);
    expect(s1.json().invoice.status).toBe('sent');
    const s2 = await app.inject({ method: 'POST', url: `/invoices/${r.json().id}/send`, headers: { cookie }, payload: { channels: ['link'] } });
    expect(s2.json().firstSend).toBe(false);
    expect(s2.json().createToSendMs).toBeNull();
    // A silly client duration (e.g. a skewed or hostile value) is dropped, not stored.
    const r2 = await post(cookie, { customerId: await customerId(cookie), lines: [line], formElapsedMs: 1_797_828_111_268 });
    const s3 = await app.inject({ method: 'POST', url: `/invoices/${r2.json().id}/send`, headers: { cookie }, payload: { channels: ['link'] } });
    expect(s3.json().createToSendMs).toBeNull();
  });

  it('cancel issues a credit note in its own gapless series; a cancelled invoice cannot be sent, and invoices cannot be deleted', async () => {
    const { cookie } = await signup();
    const id = await customerId(cookie);
    const inv = (await post(cookie, { customerId: id, lines: [line] })).json();
    const c = await app.inject({ method: 'POST', url: `/invoices/${inv.id}/cancel`, headers: { cookie }, payload: { reason: 'Wrong customer' } });
    expect(c.statusCode).toBe(200);
    expect(c.json().creditNoteNumber).toMatch(/^CN\/\d\d-\d\d\/000001$/);
    const detail = (await app.inject({ method: 'GET', url: `/invoices/${inv.id}`, headers: { cookie } })).json();
    expect(detail.status).toBe('void');
    expect(detail.creditNote.number).toBe(c.json().creditNoteNumber);
    expect((await app.inject({ method: 'POST', url: `/invoices/${inv.id}/send`, headers: { cookie }, payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/invoices/${inv.id}/cancel`, headers: { cookie }, payload: { reason: 'again' } })).statusCode).toBe(409);
    // Numbering of invoices continues; the credit note did not use an invoice number.
    expect((await post(cookie, { customerId: id, lines: [line] })).json().number).toMatch(/000002$/);
    const { getPool } = await import('../packages/core/src/index');
    await expect(getPool().query(`DELETE FROM invoices WHERE id = $1`, [inv.id])).rejects.toThrow(/cannot be deleted/);
  });

  it('login: repeated failures are throttled with Retry-After', async () => {
    const email = `thr${Date.now()}@example.com`;
    let last;
    for (let i = 0; i < 11; i++) {
      last = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'wrong-password' } });
    }
    expect(last!.statusCode).toBe(429);
    expect(last!.headers['retry-after']).toBeDefined();
  });

  it('mock gateway server-to-server endpoints require the API key', async () => {
    expect((await app.inject({ method: 'GET', url: '/mock-gateway/v1/payments?from=0&to=9999999999' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/mock-gateway/v1/orders', payload: { amount: 100 } })).statusCode).toBe(401);
  });

  it('admin routes reject a wrong token of the same length', async () => {
    const r = await app.inject({ method: 'POST', url: '/admin/reconcile', headers: { 'x-admin-token': 'dev-admin-tokeX' }, payload: {} });
    expect(r.statusCode).toBe(403);
  });
});

describe('production config', () => {
  it('refuses dev default secrets and insecure cookies in production', async () => {
    const { assertProductionConfig, config } = await import('../packages/core/src/index');
    expect(() => assertProductionConfig({ ...config, env: 'production' })).toThrow(/Refusing to start/);
    const good = {
      ...config,
      env: 'production',
      sessionSecret: 'x'.repeat(32),
      publicLinkSecret: 'y'.repeat(32),
      adminToken: 'z'.repeat(32),
      mockWebhookSecret: 'w'.repeat(32),
      mockKeySecret: 'v'.repeat(32),
      secureCookies: true,
    };
    expect(() => assertProductionConfig(good)).not.toThrow();
    expect(() => assertProductionConfig({ ...good, secureCookies: false })).toThrow(/SECURE_COOKIES/);
  });
});
