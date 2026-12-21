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

describe('HTTP API', () => {
  it('requires a session and an Idempotency-Key', async () => {
    expect((await app.inject({ method: 'GET', url: '/invoices' })).statusCode).toBe(401);
    const { cookie } = await signup();
    const cust = (await app.inject({ method: 'GET', url: '/customers', headers: { cookie } })).json().items[0];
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
    const cust = (await app.inject({ method: 'GET', url: '/customers', headers: { cookie } })).json().items[0];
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
    const cust = (await app.inject({ method: 'GET', url: '/customers', headers: { cookie: a.cookie } })).json().items[0];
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
});
