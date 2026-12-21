/**
 * Seed sample data through the same service code the API uses (numbering, tax, snapshots, payments).
 * The same script runs locally (`npm run seed`) and on the hosted demo (SEED_ON_START=true), so both match.
 *
 *  demo@parchi.test   "Annapurna Provision Stores", Pune: a GST-registered shop on Pro with ~45 tax invoices
 *                     over the last two months: paid (gateway), received in cash/UPI (recorded by owner),
 *                     part paid, sent and unpaid, overdue, and a few not sent yet.
 *  free@parchi.test   "Kiran Tailoring Works": unregistered (no GSTIN), so it issues Bills of Supply; Free plan,
 *                     18 of 20 invoices used this month.
 * Password for both: password123. All names, GSTINs and phone numbers are fictitious
 * (GSTINs use the textbook PAN pattern with a valid check digit; phones are 98000 00xxx).
 * Idempotent: does nothing if demo@parchi.test already exists.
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
  recordOwnerReceipt,
  withTx,
} from '@inv/core';

const db = getPool();

// Deterministic pseudo-random numbers so every environment gets the same data.
function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261221);
const pick = <T,>(a: readonly T[]) => a[Math.floor(rand() * a.length)];

interface Shop {
  email: string;
  name: string;
  state: string;
  gstin: string | null;
  address: string;
  phone: string;
  upi: string | null;
  plan: 'free' | 'pro';
  prefix: string;
  dueDays: number;
  customers: Array<{ name: string; state: string; phone: string; gstin?: string; email?: string; address: string }>;
  items: Array<{ name: string; hsn: string; pricePaise: number; rateBp: number; unit: string }>;
}

const DEMO: Shop = {
  email: 'demo@parchi.test',
  name: 'Annapurna Provision Stores',
  state: '27',
  gstin: '27ABCDE1234F1Z0',
  address: 'Shop 7, Ganesh Market, Kothrud, Pune 411038',
  phone: '98000 00100',
  upi: 'annapurna.stores@okbank',
  plan: 'pro',
  prefix: 'INV',
  dueDays: 15,
  customers: [
    { name: 'Hotel Sahyadri Veg', state: '27', phone: '98000 00101', gstin: '27AAAFA0001A1ZR', email: 'accounts@sahyadri.example', address: 'Paud Road, Kothrud, Pune' },
    { name: 'Joshi Sweets & Farsan', state: '27', phone: '98000 00102', gstin: '27AAAFB0002B1ZN', address: 'Karve Road, Erandwane, Pune' },
    { name: 'Green Leaf Café', state: '27', phone: '98000 00103', address: 'FC Road, Shivajinagar, Pune' },
    { name: 'Mehta Catering Services', state: '27', phone: '98000 00104', gstin: '27AAACC0003C1ZP', email: 'orders@mehtacatering.example', address: 'Baner, Pune' },
    { name: 'Sai Krupa Mess', state: '27', phone: '98000 00105', address: 'Warje, Pune' },
    { name: 'Shree Datta Tiffin Centre', state: '27', phone: '98000 00106', address: 'Karvenagar, Pune' },
    { name: 'Kaveri Foods Pvt Ltd', state: '29', phone: '98000 00107', gstin: '29AAACK0004K1ZV', email: 'purchase@kaverifoods.example', address: 'Peenya Industrial Area, Bengaluru' },
    { name: 'Gujarat Farsan Corner', state: '24', phone: '98000 00108', gstin: '24AAAFG0005G1ZB', address: 'Navrangpura, Ahmedabad' },
    { name: 'Hotel Rajdhani Thali', state: '27', phone: '98000 00109', gstin: '27AAAFJ0006J1ZU', address: 'Deccan Gymkhana, Pune' },
    { name: 'Walk-in customer', state: '27', phone: '', address: '' },
  ],
  items: [
    { name: 'Basmati Rice 25 kg bag', hsn: '1006', pricePaise: 215000, rateBp: 500, unit: 'bag' },
    { name: 'Toor Dal 30 kg bag', hsn: '0713', pricePaise: 405000, rateBp: 500, unit: 'bag' },
    { name: 'Refined Sunflower Oil 15 L tin', hsn: '1512', pricePaise: 235000, rateBp: 500, unit: 'tin' },
    { name: 'Sugar 50 kg bag', hsn: '1701', pricePaise: 225000, rateBp: 500, unit: 'bag' },
    { name: 'Wheat Atta 10 kg', hsn: '1101', pricePaise: 47000, rateBp: 500, unit: 'pack' },
    { name: 'Tea Dust 1 kg', hsn: '0902', pricePaise: 42000, rateBp: 500, unit: 'pack' },
    { name: 'Garam Masala 500 g', hsn: '0910', pricePaise: 28000, rateBp: 500, unit: 'pack' },
    { name: 'Detergent Powder 5 kg', hsn: '3402', pricePaise: 52000, rateBp: 1800, unit: 'bag' },
    { name: 'Dishwash Liquid 5 L can', hsn: '3402', pricePaise: 64000, rateBp: 1800, unit: 'can' },
    { name: 'Paper Napkins (carton of 50 packs)', hsn: '4818', pricePaise: 90000, rateBp: 1800, unit: 'carton' },
  ],
};

const FREE: Shop = {
  email: 'free@parchi.test',
  name: 'Kiran Tailoring Works',
  state: '27',
  gstin: null, // unregistered: Bills of Supply, no GST
  address: 'Shop 3, Lakshmi Complex, Hadapsar, Pune 411028',
  phone: '98000 00200',
  upi: null,
  plan: 'free',
  prefix: 'KTW',
  dueDays: 7,
  customers: [
    { name: 'Sunrise School Uniforms', state: '27', phone: '98000 00201', address: 'Magarpatta, Pune' },
    { name: 'Hotel Sahyadri Veg', state: '27', phone: '98000 00202', address: 'Paud Road, Kothrud, Pune' },
    { name: 'Walk-in customer', state: '27', phone: '', address: '' },
  ],
  items: [
    { name: 'Shirt stitching', hsn: '9988', pricePaise: 45000, rateBp: 0, unit: 'pc' },
    { name: 'Trouser alteration', hsn: '9988', pricePaise: 15000, rateBp: 0, unit: 'pc' },
    { name: 'School uniform set stitching', hsn: '9988', pricePaise: 85000, rateBp: 0, unit: 'set' },
    { name: 'Waiter uniform stitching', hsn: '9988', pricePaise: 95000, rateBp: 0, unit: 'set' },
  ],
};

async function createShop(s: Shop) {
  const hash = await hashPassword('password123');
  return withTx(db, async (tx) => {
    const b = await one<{ id: string }>(
      tx,
      `INSERT INTO businesses (name, state_code, plan_code, gstin, address, phone, upi_id, invoice_prefix, default_due_days,
         default_gst_rate_bp, created_at, onboarded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() - interval '120 days', now() - interval '120 days') RETURNING id`,
      [s.name, s.state, s.plan, s.gstin, s.address, s.phone, s.upi, s.prefix, s.dueDays, s.gstin ? 500 : 0],
    );
    await tx.query(`INSERT INTO users (business_id, email, password_hash) VALUES ($1,$2,$3)`, [b!.id, s.email, hash]);
    const customerIds: string[] = [];
    for (const c of s.customers) {
      const r = await one<{ id: string }>(
        tx,
        `INSERT INTO customers (business_id, name, state_code, phone, gstin, email, address) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [b!.id, c.name, c.state, c.phone || null, c.gstin ?? null, c.email ?? null, c.address || null],
      );
      customerIds.push(r!.id);
    }
    const itemIds: string[] = [];
    for (const it of s.items) {
      const r = await one<{ id: string }>(
        tx,
        `INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp, unit) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [b!.id, it.name, it.hsn, it.pricePaise, it.rateBp, it.unit],
      );
      itemIds.push(r!.id);
    }
    return { businessId: b!.id, customerIds, itemIds };
  });
}

const istToday = () => new Date(Date.now() + 330 * 60_000);
const isoDaysAgo = (n: number) => new Date(istToday().getTime() - n * 86_400_000).toISOString().slice(0, 10);

/** Days ago (descending) spread over a window but never before 1 April of the current financial year. */
function spreadDates(count: number, windowDays: number) {
  const t = istToday();
  const fyStart = new Date(Date.UTC(t.getUTCMonth() >= 3 ? t.getUTCFullYear() : t.getUTCFullYear() - 1, 3, 1));
  const maxBack = Math.min(windowDays, Math.floor((t.getTime() - fyStart.getTime()) / 86_400_000));
  return Array.from({ length: count }, () => Math.floor(rand() * (maxBack + 1))).sort((a, b) => b - a);
}

type Outcome = 'paid' | 'owner_cash' | 'owner_upi' | 'part_paid' | 'sent' | 'not_sent';
function outcomeFor(daysAgo: number, dueDays: number): Outcome {
  const r = rand();
  if (daysAgo <= 2) return r < 0.5 ? 'not_sent' : 'sent';
  if (daysAgo <= dueDays) return r < 0.35 ? 'paid' : r < 0.45 ? 'owner_upi' : r < 0.55 ? 'part_paid' : r < 0.9 ? 'sent' : 'not_sent';
  return r < 0.55 ? 'paid' : r < 0.67 ? 'owner_cash' : r < 0.75 ? 'owner_upi' : r < 0.85 ? 'part_paid' : 'sent'; // older unpaid = overdue
}

async function seedInvoices(s: Shop, ids: { businessId: string; customerIds: string[]; itemIds: string[] }, count: number, windowDays: number) {
  const counts: Record<string, number> = {};
  for (const back of spreadDates(count, windowDays)) {
    const issue = isoDaysAgo(back);
    const ci = Math.floor(rand() * s.customers.length);
    const lines = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => {
      const ii = Math.floor(rand() * s.items.length);
      const it = s.items[ii];
      return { itemId: ids.itemIds[ii], description: it.name, hsn: it.hsn, quantity: 1 + Math.floor(rand() * 4), unitPricePaise: it.pricePaise, gstRateBp: it.rateBp };
    });
    const { invoice } = await createInvoice(db, {
      businessId: ids.businessId,
      idempotencyKey: `seed-${randomUUID()}`,
      input: { customerId: ids.customerIds[ci], issueDate: issue, lines },
    });
    const outcome = outcomeFor(back, s.dueDays);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    // Backdate creation (and sending) to the invoice date. Immutable columns are not touched.
    await db.query(
      `UPDATE invoices SET created_at = $2::date + interval '11 hours',
              status = CASE WHEN $3 THEN 'sent' ELSE status END,
              sent_at = CASE WHEN $3 THEN $2::date + interval '11 hours 5 minutes' ELSE NULL END
       WHERE id = $1`,
      [invoice.id, issue, outcome !== 'not_sent'],
    );
    const paidOn = new Date(Date.parse(issue) + Math.min(back, 1 + Math.floor(rand() * 6)) * 86_400_000);
    if (outcome === 'paid' || outcome === 'part_paid') {
      const orderId = `order_seed_${randomUUID().slice(0, 12)}`;
      await db.query(
        `INSERT INTO payment_orders (business_id, invoice_id, gateway, gateway_order_id, amount_paise) VALUES ($1,$2,'mock',$3,$4)`,
        [ids.businessId, invoice.id, orderId, invoice.totalPaise],
      );
      await withTx(db, (tx) =>
        recordCapturedPayment(
          tx,
          'mock',
          {
            id: `pay_seed_${randomUUID().slice(0, 12)}`,
            orderId,
            amountPaise: outcome === 'paid' ? invoice.totalPaise : Math.round(invoice.totalPaise * 0.4),
            currency: 'INR',
            status: 'captured',
            method: pick(['upi', 'upi', 'card', 'netbanking'] as const),
            notes: {},
            createdAt: paidOn,
          },
          'webhook',
        ),
      );
    } else if (outcome === 'owner_cash' || outcome === 'owner_upi') {
      await recordOwnerReceipt(db, {
        businessId: ids.businessId,
        userId: null,
        invoiceId: invoice.id,
        amountPaise: invoice.totalPaise,
        method: outcome === 'owner_cash' ? 'cash' : 'upi',
        receivedOn: paidOn.toISOString().slice(0, 10),
        note: outcome === 'owner_cash' ? 'Cash at the counter' : 'UPI to shop QR',
      });
    }
  }
  // Historical PDFs: bulk priority, so they never delay a freshly created invoice.
  await db.query(`UPDATE outbox SET published_at = now() WHERE business_id = $1 AND published_at IS NULL`, [ids.businessId]);
  await db.query(
    `INSERT INTO jobs (kind, business_id, payload, priority, dedupe_key)
     SELECT 'pdf.render', business_id, jsonb_build_object('invoiceId', id, 'version', pdf_version), 10, 'pdf:' || id || ':v' || pdf_version
     FROM invoices WHERE business_id = $1 AND pdf_status = 'pending'
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING`,
    [ids.businessId],
  );
  // Plan usage = invoices dated this month (the seed creates them all "now").
  await db.query(
    `INSERT INTO usage_counters (business_id, period, invoices_created)
     VALUES ($1, to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'),
             (SELECT count(*) FROM invoices WHERE business_id = $1 AND issue_date >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date))
     ON CONFLICT (business_id, period) DO UPDATE SET invoices_created = EXCLUDED.invoices_created`,
    [ids.businessId],
  );
  return counts;
}

async function main() {
  await migrate(db, console.log);
  if (await one(db, `SELECT 1 FROM users WHERE email = $1`, [DEMO.email])) {
    console.log('Seed data already present (demo@parchi.test exists). Nothing to do.');
    return;
  }
  const t0 = Date.now();
  const demo = await createShop(DEMO);
  const demoCounts = await seedInvoices(DEMO, demo, 45, 60);
  const free = await createShop(FREE);
  // 18 invoices this month (near the Free limit of 20).
  const dayOfMonth = istToday().getUTCDate();
  const freeCounts = await seedInvoices(FREE, free, 18, Math.max(0, dayOfMonth - 1));
  console.log(`Seeded in ${((Date.now() - t0) / 1000).toFixed(1)}s:`, { demo: demoCounts, free: freeCounts });
  console.log('Log in as demo@parchi.test / password123 (or free@parchi.test / password123)');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePool());
