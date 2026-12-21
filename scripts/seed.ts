/**
 * Seed sample data through the same service code the API uses (numbering, tax, snapshots).
 *  - demo@parchi.test       Pro, the "big tenant": ~1,500 invoices, mix of paid / part paid / overdue
 *  - free@parchi.test       Free plan, 18 of 20 invoices used this month (to show the limit UI)
 *  - shop1..3@parchi.test   small businesses with a handful of invoices
 * Password for all: password123
 * Historical PDFs are queued at bulk priority so new invoices (interactive priority) render first.
 */
import { randomUUID } from 'node:crypto';
import {
  closePool,
  createInvoice,
  getPool,
  hashPassword,
  migrate,
  one,
  recordCapturedPayment,
  withTx,
} from '@inv/core';

const db = getPool();
const BIG_COUNT = Number(process.env.SEED_BIG_INVOICES ?? 1500);

const CUSTOMERS = [
  ['Rahul Traders', '27'], ['Mehta Electronics', '27'], ['Sai Medical', '27'], ['गुप्ता जनरल स्टोर', '09'],
  ['Kaveri Foods', '29'], ['Lakshmi Textiles', '33'], ['Om Hardware', '24'], ['Joshi & Sons', '27'],
  ['Annapurna Caterers', '27'], ['Bharat Auto Parts', '06'], ['श्री गणेश ट्रेडर्स', '27'], ['Green Leaf Cafe', '07'],
] as const;
const ITEMS = [
  ['Basmati rice 25kg', '1006', 185000, 500], ['Sunflower oil 15L', '1512', 210000, 500], ['LED bulb 9W (box of 10)', '8539', 99000, 1800],
  ['Printer paper A4 (ream)', '4802', 32000, 1200], ['शुद्ध देसी घी 1L', '0405', 72000, 1200], ['Installation charges', '9987', 50000, 1800],
  ['Annual maintenance', '9987', 1200000, 1800], ['Steel almirah', '9403', 1450000, 1800],
] as const;

async function user(email: string, businessName: string, state: string, plan: 'free' | 'pro') {
  const existing = await one<any>(db, `SELECT business_id FROM users WHERE email = $1`, [email]);
  if (existing) return { businessId: existing.business_id as string, existed: true };
  const hash = await hashPassword('password123');
  return withTx(db, async (tx) => {
    const b = await one<{ id: string }>(
      tx,
      `INSERT INTO businesses (name, state_code, plan_code, gstin, address, phone, created_at, onboarded_at)
       VALUES ($1,$2,$3,$4,$5,'9820012345', now() - interval '200 days', now() - interval '200 days') RETURNING id`,
      [businessName, state, plan, plan === 'pro' ? `${state}ABCDE1234F1Z5` : null, 'Main Market, Pune'],
    );
    await tx.query(`INSERT INTO users (business_id, email, password_hash) VALUES ($1,$2,$3)`, [b!.id, email, hash]);
    return { businessId: b!.id, existed: false };
  });
}

async function catalog(businessId: string) {
  const custIds: string[] = [];
  for (const [name, st] of CUSTOMERS) {
    const c = await one<{ id: string }>(
      db,
      `INSERT INTO customers (business_id, name, state_code, phone, email) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [businessId, name, st, `98${Math.floor(10000000 + Math.random() * 89999999)}`, null],
    );
    custIds.push(c!.id);
  }
  for (const [name, hsn, price, rate] of ITEMS) {
    await db.query(`INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp) VALUES ($1,$2,$3,$4,$5)`, [businessId, name, hsn, price, rate]);
  }
  return custIds;
}

const pick = <T,>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];

async function invoices(businessId: string, custIds: string[], n: number, opts: { daysBack: number; payRatio: number }) {
  const today = new Date(Date.now() + 330 * 60_000);
  const fyStart = new Date(Date.UTC(today.getUTCMonth() >= 3 ? today.getUTCFullYear() : today.getUTCFullYear() - 1, 3, 1));
  const maxBack = Math.min(opts.daysBack, Math.floor((today.getTime() - fyStart.getTime()) / 86_400_000));
  const dates = Array.from({ length: n }, () => Math.floor(Math.random() * (maxBack + 1))).sort((a, b) => b - a);
  let i = 0;
  for (const back of dates) {
    const issue = new Date(today.getTime() - back * 86_400_000).toISOString().slice(0, 10);
    const due = new Date(today.getTime() - (back - 15) * 86_400_000).toISOString().slice(0, 10);
    const lines = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => {
      const [name, hsn, price, rate] = pick(ITEMS);
      return { description: name, hsn, quantity: 1 + Math.floor(Math.random() * 5), unitPricePaise: price, gstRateBp: rate };
    });
    const r = await createInvoice(db, {
      businessId,
      idempotencyKey: `seed-${randomUUID()}`,
      input: { customerId: pick(custIds), issueDate: issue, dueDate: due, lines },
    });
    const id = r.invoice.id;
    await db.query(`UPDATE invoices SET status = 'sent', sent_at = $2::date + interval '1 hour', created_at = $2::date + interval '30 minutes' WHERE id = $1`, [id, issue]);
    const roll = Math.random();
    if (back > 3 && roll < opts.payRatio) {
      const full = Math.random() < 0.85;
      const orderId = `order_seed_${randomUUID().slice(0, 12)}`;
      await db.query(`INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,'mock',$3,$4)`, [businessId, id, orderId, r.invoice.totalPaise]);
      await withTx(db, (tx) =>
        recordCapturedPayment(tx, 'mock', {
          id: `pay_seed_${randomUUID().slice(0, 12)}`,
          orderId,
          amountPaise: full ? r.invoice.totalPaise : Math.floor(r.invoice.totalPaise / 2),
          status: 'captured',
          currency: 'INR',
          notes: {},
          method: 'upi',
          createdAt: new Date(Date.parse(issue) + 3 * 86_400_000),
        }, 'reconciliation'),
      );
    }
    if (++i % 250 === 0) console.log(`  ${i}/${n}`);
  }
  // Historical PDFs: bulk priority, so they never delay a freshly created invoice.
  await db.query(`UPDATE outbox SET published_at = now() WHERE business_id = $1 AND published_at IS NULL`, [businessId]);
  await db.query(
    `INSERT INTO jobs (kind, business_id, payload, priority, dedupe_key)
     SELECT 'pdf.render', business_id, jsonb_build_object('invoiceId', id, 'version', pdf_version), 10, 'pdf:' || id || ':v' || pdf_version
     FROM invoices WHERE business_id = $1 AND pdf_status = 'pending'
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING`,
    [businessId],
  );
  await db.query(`INSERT INTO usage_counters (business_id, period, invoices_created) VALUES ($1, to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'), 0) ON CONFLICT DO NOTHING`, [businessId]);
  await db.query(
    `UPDATE usage_counters SET invoices_created = (SELECT count(*) FROM invoices WHERE business_id = $1
       AND issue_date >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date)
     WHERE business_id = $1 AND period = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')`,
    [businessId],
  );
}

async function main() {
  await migrate(db, console.log);
  const t0 = Date.now();
  const big = await user('demo@parchi.test', 'Big Bazaar Wholesale (demo)', '27', 'pro');
  if (big.existed) {
    console.log('Seed data already present (demo@parchi.test exists). Nothing to do.');
    return;
  }
  console.log(`Seeding big tenant with ${BIG_COUNT} invoices...`);
  await invoices(big.businessId, await catalog(big.businessId), BIG_COUNT, { daysBack: 240, payRatio: 0.7 });

  const free = await user('free@parchi.test', 'Free Plan Tailors', '27', 'free');
  // 18 this month so the free-plan meter is near its limit
  const freeCust = await catalog(free.businessId);
  await invoices(free.businessId, freeCust, 18, { daysBack: 0, payRatio: 0.3 });

  for (const [i, st] of [['1', '27'], ['2', '29'], ['3', '07']] as const) {
    const s = await user(`shop${i}@parchi.test`, `Corner Shop ${i}`, st, 'free');
    await invoices(s.businessId, await catalog(s.businessId), 6, { daysBack: 60, payRatio: 0.5 });
  }
  console.log(`Seeded in ${((Date.now() - t0) / 1000).toFixed(1)}s. Log in as demo@parchi.test / password123`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePool());
