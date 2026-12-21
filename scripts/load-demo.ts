/**
 * LOAD DEMO (the tricky part of Case 2):
 *   500 invoices created at once (with idempotency keys and deliberate retries) while
 *   (a) readers poll GET /invoices and GET /dashboard and we measure p50/p95 ("app stays usable"), and
 *   (b) payment webhooks for those invoices arrive duplicated and out of order (mock gateway, Razorpay format).
 * Asserts: 500 invoices, 500 unique numbers, no gaps per business, payments recorded == unique gateway payments,
 * PDF queue drain time and max PDF latency vs the 30 s target.
 *
 * Usage: npm run load:demo     (starts API + worker itself if API_URL is not already up)
 * Output: docs/load-results/load-demo-<ts>.json, docs/load-results/latest.json, docs/LOAD_TEST.md (results section)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpus, totalmem, platform, release } from 'node:os';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import pg from 'pg';

const API = process.env.API_URL ?? 'http://localhost:4000';
const DB_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/invoicing';
const ADMIN = process.env.ADMIN_TOKEN ?? 'dev-admin-token';

const N_BIG = 480; // big tenant
const N_SMALL_TENANTS = 4;
const N_PER_SMALL = 5; // 4 x 5 = 20 -> 500 total
const N_CONCURRENT_RETRIES = 60; // same key + same body, fired at the same moment as the original
const N_LATE_RETRIES = 10; // same key + same body, after the burst
const N_CONFLICTS = 5; // same key + different body -> 409
const N_PAY_FULL = 120;
const N_PAY_PARTIAL = 40; // two part-payments each
const N_PAY_DROPPED = 20; // webhook never delivered -> must be recovered by reconciliation
const READERS = 4;
const PDF_TARGET_S = 30;
// "App stays usable" thresholds (asserted, not just reported):
const READ_P95_MAX_MS = 500; // list + dashboard p95 during the burst
const SMALL_CREATE_P95_MAX_MS = 2000; // small businesses' creates while a big one floods the API
const SMALL_PDF_MAX_S = 10; // fairness: small businesses' PDFs while the big one has a 480-PDF backlog

// ---------------------------------------------------------------- helpers
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const stats = (xs: number[]) => ({ n: xs.length, p50: round(pct(xs, 50)), p95: round(pct(xs, 95)), p99: round(pct(xs, 99)), max: round(Math.max(0, ...xs)) });

interface Res { status: number; body: any; headers: Headers; ms: number }
async function http(method: string, path: string, opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const t = performance.now();
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, headers: res.headers, ms: performance.now() - t };
}

const children: ChildProcess[] = [];
async function ensureStack() {
  const up = await fetch(`${API}/health`).then((r) => r.ok).catch(() => false);
  if (up) { console.log(`Using running API at ${API}`); return false; }
  console.log('API not running: starting API + worker for the demo...');
  const env = { ...process.env, LOG_LEVEL: 'warn' };
  // Spawn tsx directly in its own process group so the whole tree (tsx + node) is stopped at the end.
  const tsx = 'node_modules/.bin/tsx';
  children.push(spawn(tsx, ['apps/api/src/main.ts'], { env, stdio: ['ignore', 'inherit', 'inherit'], detached: true }));
  children.push(spawn(tsx, ['apps/worker/src/main.ts'], { env, stdio: ['ignore', 'inherit', 'inherit'], detached: true }));
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)) { await sleep(1500); return true; }
  }
  throw new Error('API did not start');
}

async function signup(name: string, state: string) {
  const email = `load+${randomUUID().slice(0, 8)}@example.com`;
  const r = await http('POST', '/auth/signup', { body: { email, password: 'password123', businessName: name, stateCode: state } });
  if (r.status !== 201) throw new Error(`signup failed ${r.status} ${JSON.stringify(r.body)}`);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  await http('POST', `/admin/businesses/${r.body.businessId}/plan`, { body: { planCode: 'pro' }, headers: { 'x-admin-token': ADMIN } });
  // GST-registered (fictitious GSTIN with a valid check digit), so these are tax invoices with CGST/SGST/IGST.
  const gstin = { '27': '27ABCDE1234F1Z0', '29': '29ABCDE1234F1ZW' }[state];
  if (gstin) await http('PATCH', '/business', { cookie, body: { gstin } });
  return { businessId: r.body.businessId as string, cookie };
}

const ITEMS = [
  ['Basmati rice 25kg', 185000, 500], ['बासमती चावल 5kg', 64900, 500], ['LED bulb 9W', 9900, 1800],
  ['शुद्ध देसी घी 1L', 72000, 1200], ['Installation charges', 50000, 1800], ['Printer paper A4', 32000, 1200],
] as const;
function body(customerId: string, i: number) {
  const n = 1 + (i % 3);
  return {
    customerId,
    lines: Array.from({ length: n }, (_, j) => {
      const [d, p, r] = ITEMS[(i + j) % ITEMS.length];
      return { description: d, quantity: 1 + ((i + j) % 4), unitPricePaise: p, gstRateBp: r };
    }),
    notes: `load demo #${i}`,
  };
}

// ---------------------------------------------------------------- main
async function main() {
  const started = await ensureStack();
  const db = new pg.Client({ connectionString: DB_URL });
  await db.connect();
  const runId = new Date().toISOString().replace(/[:.]/g, '-');

  // --- setup tenants and customers
  const big = await signup('Load Test Wholesale (big tenant)', '27');
  const smalls = await Promise.all(Array.from({ length: N_SMALL_TENANTS }, (_, i) => signup(`Small Shop ${i + 1}`, '29')));
  const mkCustomers = async (t: { cookie: string }, n: number) =>
    Promise.all(Array.from({ length: n }, (_, i) => http('POST', '/customers', { cookie: t.cookie, body: { name: `Customer ${i + 1}`, phone: '9876543210', stateCode: i % 3 === 0 ? '29' : '27' } }).then((r) => r.body.id as string)));
  const bigCustomers = await mkCustomers(big, 20);
  const smallCustomers = await Promise.all(smalls.map((s) => mkCustomers(s, 2)));
  const tenantIds = [big.businessId, ...smalls.map((s) => s.businessId)];

  // --- baseline read latency (no load)
  const baseline: number[] = [];
  for (let i = 0; i < 30; i++) {
    baseline.push((await http('GET', '/invoices?limit=20', { cookie: big.cookie })).ms);
    baseline.push((await http('GET', '/dashboard', { cookie: big.cookie })).ms);
  }

  // --- Phase 0: the same 480-create burst for one business with no webhooks and no readers.
  // Separates "what the create path can do" from "what it does while sharing the box with everything else".
  const iso = await signup('Isolation Tenant', '27');
  const isoCust = (await mkCustomers(iso, 1))[0];
  const isoLat: number[] = [];
  const tIso = performance.now();
  await Promise.all(Array.from({ length: N_BIG }, (_, i) =>
    http('POST', '/invoices', { cookie: iso.cookie, body: body(isoCust, i), headers: { 'idempotency-key': `iso-${runId}-${i}` } }).then((r) => {
      if (r.status !== 201) throw new Error(`isolated create ${r.status}`);
      isoLat.push(r.ms);
    })));
  const isoMs = performance.now() - tIso;
  console.log(`Phase 0 (creates only, one business): ${N_BIG} in ${Math.round(isoMs)} ms; waiting for its PDFs to drain...`);
  for (let i = 0; i < 300; i++) {
    const r = await db.query(`SELECT count(*) FILTER (WHERE pdf_status <> 'ready')::int AS n FROM invoices WHERE business_id = $1`, [iso.businessId]);
    if (r.rows[0].n === 0) break;
    await sleep(200);
  }

  // --- plan the 500 creates
  interface Req { tenant: { cookie: string; businessId: string }; key: string; body: any; idx: number }
  const reqs: Req[] = [];
  for (let i = 0; i < N_BIG; i++) reqs.push({ tenant: big, key: `load-${runId}-big-${i}`, body: body(bigCustomers[i % bigCustomers.length], i), idx: i });
  smalls.forEach((s, si) => {
    for (let i = 0; i < N_PER_SMALL; i++) reqs.push({ tenant: s, key: `load-${runId}-s${si}-${i}`, body: body(smallCustomers[si][i % 2], 1000 + i), idx: 1000 * (si + 1) + i });
  });
  // interleave small-tenant requests among the big ones (they arrive during the burst, not first)
  reqs.sort((a, b) => (a.tenant === big ? a.idx : 40 + (a.idx % 1000) * 97) - (b.tenant === big ? b.idx : 40 + (b.idx % 1000) * 97));
  const retryTargets = reqs.filter((r) => r.tenant === big).slice(0, N_CONCURRENT_RETRIES);

  // --- readers run for the whole burst until PDFs drain
  let readersOn = true;
  const readLat: number[] = [];
  const readErrors: number[] = [];
  const readers = Array.from({ length: READERS }, async (_, ri) => {
    let k = 0;
    while (readersOn) {
      const path = (k++ + ri) % 2 === 0 ? '/invoices?limit=20' : '/dashboard';
      try {
        const r = await http('GET', path, { cookie: big.cookie });
        readLat.push(r.ms);
        if (r.status !== 200) readErrors.push(r.status);
      } catch { readErrors.push(0); }
      await sleep(50);
    }
  });

  // --- payments pipeline, chained on each create as soon as it returns
  const createdIds = new Map<string, string>(); // key -> invoice id
  const payJobs: Promise<any>[] = [];
  const droppedPaymentIds: string[] = [];
  const payStats = { checkouts: 0, mockPayCalls: 0, webhookDeliveries: 0, extraReplays: 0, droppedWebhookPayments: 0, nonOkWebhookResponses: 0 };
  let payPlanIdx = 0;
  const startPayment = (inv: any) => {
    const i = payPlanIdx++;
    let plan: 'full' | 'partial' | 'dropped' | null = null;
    if (i < N_PAY_FULL) plan = 'full';
    else if (i < N_PAY_FULL + N_PAY_PARTIAL) plan = 'partial';
    else if (i < N_PAY_FULL + N_PAY_PARTIAL + N_PAY_DROPPED) plan = 'dropped';
    if (!plan) return;
    const token = inv.publicUrl.split('/i/')[1];
    payJobs.push((async () => {
      const co = await http('POST', `/public/invoices/${token}/checkout`, { body: {} });
      payStats.checkouts++;
      if (co.status !== 200) throw new Error(`checkout ${co.status} ${JSON.stringify(co.body)}`);
      const pay = async (amountPaise: number | undefined, deliver: any) => {
        const r = await http('POST', `/mock-gateway/v1/orders/${co.body.orderId}/pay`, { body: { amountPaise, deliver } });
        payStats.mockPayCalls++;
        if (r.status !== 200) throw new Error(`mock pay ${r.status} ${JSON.stringify(r.body)}`);
        payStats.webhookDeliveries += (r.body.deliveryStatuses ?? []).length;
        payStats.nonOkWebhookResponses += (r.body.deliveryStatuses ?? []).filter((s: number) => s !== 200).length;
        return r.body;
      };
      const replay = async (signed: Array<{ eventId: string; body: string; signature: string }>) => {
        // Extra redeliveries of the exact signed events, shuffled and concurrent (like a gateway retry storm).
        const shuffled = [...signed].sort(() => Math.random() - 0.5);
        const codes = await Promise.all(shuffled.map((s) => fetch(`${API}/webhooks/mock`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-razorpay-signature': s.signature, 'x-razorpay-event-id': s.eventId },
          body: s.body,
        }).then((r) => r.status)));
        payStats.extraReplays += codes.length;
        payStats.nonOkWebhookResponses += codes.filter((c) => c !== 200).length;
      };
      if (plan === 'full') {
        const p = await pay(undefined, { mode: 'sync', duplicates: 3, outOfOrder: true });
        await replay(p.signed);
      } else if (plan === 'partial') {
        const first = Math.floor(co.body.amountPaise * 0.4);
        const [a, b] = await Promise.all([
          pay(first, { mode: 'sync', duplicates: 2, outOfOrder: true }),
          pay(co.body.amountPaise - first, { mode: 'sync', duplicates: 2, outOfOrder: true }),
        ]);
        await replay([...a.signed, ...b.signed]);
      } else {
        const dropped = await pay(undefined, { mode: 'none', duplicates: 1, outOfOrder: false });
        droppedPaymentIds.push(dropped.paymentId);
        payStats.droppedWebhookPayments++;
      }
    })().catch((e) => { console.error('payment flow error:', e.message); throw e; }));
  };

  // --- THE BURST
  console.log(`\nBurst: ${reqs.length} creates + ${N_CONCURRENT_RETRIES} concurrent retries, ${READERS} readers, payments with duplicate/out-of-order webhooks...`);
  const createLat: number[] = [];
  const createLatBig: number[] = [];
  const createLatSmall: number[] = [];
  const statusCounts: Record<string, number> = {};
  const t0 = Date.now();
  const tBurst = performance.now();
  const originals = reqs.map((r) =>
    http('POST', '/invoices', { cookie: r.tenant.cookie, body: r.body, headers: { 'idempotency-key': r.key } }).then((res) => {
      createLat.push(res.ms);
      (r.tenant === big ? createLatBig : createLatSmall).push(res.ms);
      statusCounts[res.status] = (statusCounts[res.status] ?? 0) + 1;
      if (res.status === 201) {
        createdIds.set(r.key, res.body.id);
        if (r.tenant === big) startPayment(res.body);
      }
      return res;
    }),
  );
  const retries = retryTargets.map((r) =>
    http('POST', '/invoices', { cookie: r.tenant.cookie, body: r.body, headers: { 'idempotency-key': r.key } }).then((res) => ({ r, res })),
  );
  const [origRes, retryRes] = await Promise.all([Promise.all(originals), Promise.all(retries)]);
  const burstMs = performance.now() - tBurst;

  // late retries and conflicting bodies
  const late = await Promise.all(retryTargets.slice(0, N_LATE_RETRIES).map((r) =>
    http('POST', '/invoices', { cookie: r.tenant.cookie, body: r.body, headers: { 'idempotency-key': r.key } }).then((res) => ({ r, res }))));
  const conflicts = await Promise.all(retryTargets.slice(0, N_CONFLICTS).map((r) =>
    http('POST', '/invoices', { cookie: r.tenant.cookie, body: { ...r.body, notes: 'changed body' }, headers: { 'idempotency-key': r.key } })));

  // wait for payments to finish
  const payResults = await Promise.allSettled(payJobs);
  const payFailures = payResults.filter((p) => p.status === 'rejected').length;
  const paymentsDoneMs = Date.now() - t0;

  // --- wait for PDFs to drain
  let pdfDrainMs = -1;
  const deadline = Date.now() + 180_000;
  for (;;) {
    const r = await db.query(`SELECT count(*) FILTER (WHERE pdf_status = 'ready')::int AS ready, count(*)::int AS total FROM invoices WHERE business_id = ANY($1::uuid[])`, [tenantIds]);
    if (r.rows[0].ready === r.rows[0].total && r.rows[0].total > 0) break;
    if (Date.now() > deadline) break;
    await sleep(200);
  }
  readersOn = false;
  await Promise.all(readers);
  const pdfRows = (await db.query(
    `SELECT business_id, pdf_status, EXTRACT(EPOCH FROM (pdf_ready_at - created_at))::float AS lat_s, pdf_render_ms, pdf_ready_at
     FROM invoices WHERE business_id = ANY($1::uuid[])`, [tenantIds])).rows;
  const lastReady = Math.max(...pdfRows.filter((r) => r.pdf_ready_at).map((r) => new Date(r.pdf_ready_at).getTime()));
  pdfDrainMs = lastReady - t0;
  const pdfLat = pdfRows.filter((r) => r.lat_s !== null).map((r) => r.lat_s * 1000);
  const pdfLatBig = pdfRows.filter((r) => r.business_id === big.businessId && r.lat_s !== null).map((r) => r.lat_s * 1000);
  const pdfLatSmall = pdfRows.filter((r) => r.business_id !== big.businessId && r.lat_s !== null).map((r) => r.lat_s * 1000);
  const renderMs = pdfRows.filter((r) => r.pdf_render_ms !== null).map((r) => r.pdf_render_ms);

  // --- reconciliation: recover the payments whose webhooks were dropped
  const rec1 = await http('POST', '/admin/reconcile', { body: { minutes: 30 }, headers: { 'x-admin-token': ADMIN } });
  const rec2 = await http('POST', '/admin/reconcile', { body: { minutes: 30 }, headers: { 'x-admin-token': ADMIN } });

  // ---------------------------------------------------------------- verification (database)
  const q = async (sql: string, params: unknown[] = [tenantIds]) => (await db.query(sql, params)).rows;
  const [{ invoices: invoiceCount, unique_numbers }] = await q(`SELECT count(*)::int AS invoices, count(DISTINCT (business_id, number))::int AS unique_numbers FROM invoices WHERE business_id = ANY($1::uuid[])`);
  const gaps = await q(`SELECT business_id, count(*)::int AS n, min(seq) AS min_seq, max(seq) AS max_seq, count(DISTINCT seq)::int AS distinct_seq FROM invoices WHERE business_id = ANY($1::uuid[]) GROUP BY business_id`);
  const gapless = gaps.every((g) => g.min_seq === 1 && g.max_seq === g.n && g.distinct_seq === g.n);
  const maxNumberLen = (await q(`SELECT max(char_length(number))::int AS l FROM invoices WHERE business_id = ANY($1::uuid[])`))[0].l;
  const [{ recorded }] = await q(`SELECT count(*)::int AS recorded FROM payments WHERE business_id = ANY($1::uuid[])`);
  const [{ unique_gateway }] = await q(
    `SELECT count(*)::int AS unique_gateway FROM mock_gateway.payments mp
     JOIN payment_orders po ON po.gateway = 'mock' AND po.gateway_order_id = mp.order_id
     WHERE po.business_id = ANY($1::uuid[]) AND mp.status = 'captured'`);
  const [{ dup_payment_ids }] = await q(`SELECT count(*)::int AS dup_payment_ids FROM (SELECT gateway_payment_id FROM payments WHERE business_id = ANY($1::uuid[]) GROUP BY 1 HAVING count(*) > 1) d`);
  const inconsistent = await q(
    `SELECT i.id FROM invoices i LEFT JOIN (SELECT invoice_id, sum(amount_paise) s FROM payments GROUP BY 1) p ON p.invoice_id = i.id
     WHERE i.business_id = ANY($1::uuid[]) AND (COALESCE(p.s,0) <> i.amount_paid_paise
       OR (i.status = 'paid') <> (i.amount_paid_paise >= i.total_paise AND i.amount_paid_paise > 0)
       OR (i.status = 'partially_paid') <> (i.amount_paid_paise > 0 AND i.amount_paid_paise < i.total_paise))`);
  const statusBreakdown = await q(`SELECT status, count(*)::int AS n FROM invoices WHERE business_id = ANY($1::uuid[]) GROUP BY 1 ORDER BY 1`);
  const eventResults = await q(
    `SELECT pe.result, count(*)::int AS n FROM payment_events pe
     WHERE pe.gateway = 'mock' AND pe.payload->'payload'->'payment'->'entity'->>'order_id' IN (SELECT gateway_order_id FROM payment_orders WHERE business_id = ANY($1::uuid[]))
     GROUP BY 1 ORDER BY 1`);
  const [{ n: droppedRecovered }] = await q(
    `SELECT count(*)::int AS n FROM payments WHERE gateway = 'mock' AND source = 'reconciliation' AND gateway_payment_id = ANY($1::text[])`,
    [droppedPaymentIds],
  );
  const bySource = await q(`SELECT source, count(*)::int AS n FROM payments WHERE business_id = ANY($1::uuid[]) GROUP BY 1 ORDER BY 1`);

  const retriesSameId = retryRes.every(({ r, res }) => res.status === 201 && res.body.id === createdIds.get(r.key));
  const retriesReplayed = retryRes.filter(({ res }) => res.headers.get('idempotent-replayed') === 'true').length;
  const lateSameId = late.every(({ r, res }) => res.status === 201 && res.body.id === createdIds.get(r.key) && res.headers.get('idempotent-replayed') === 'true');
  const conflicts409 = conflicts.filter((c) => c.status === 409).length;
  const totalCreates = origRes.length;

  const checks = {
    invoicesCreated: { expected: 500, actual: invoiceCount, ok: invoiceCount === 500 },
    uniqueInvoiceNumbers: { expected: 500, actual: unique_numbers, ok: unique_numbers === 500 },
    gaplessPerBusiness: { ok: gapless, detail: gaps.map((g) => ({ n: g.n, seq: `${g.min_seq}..${g.max_seq}` })) },
    invoiceNumberMaxLength: { expected: '<= 16', actual: maxNumberLen, ok: maxNumberLen <= 16 },
    concurrentRetriesReturnedOriginal: { ok: retriesSameId, replayedHeader: retriesReplayed, of: retryRes.length },
    lateRetriesReturnedOriginal: { ok: lateSameId, of: late.length },
    changedBodyRejected409: { expected: N_CONFLICTS, actual: conflicts409, ok: conflicts409 === N_CONFLICTS },
    paymentsRecordedEqualsUniqueGatewayPayments: { recorded, uniqueGatewayPayments: unique_gateway, ok: recorded === unique_gateway },
    noPaymentRecordedTwice: { duplicateGatewayPaymentIds: dup_payment_ids, ok: dup_payment_ids === 0 },
    invoiceTotalsConsistentWithPayments: { inconsistentInvoices: inconsistent.length, ok: inconsistent.length === 0 },
    // Either this script's reconciliation call or the worker's own scheduled reconciliation may get there first;
    // what matters is that every dropped-webhook payment ends up recorded exactly once, via reconciliation.
    reconciliationRecoveredDroppedWebhooks: {
      dropped: droppedPaymentIds.length,
      recordedViaReconciliation: droppedRecovered,
      scriptFirstRun: rec1.body,
      scriptSecondRun: rec2.body,
      ok: droppedPaymentIds.length === N_PAY_DROPPED && droppedRecovered === droppedPaymentIds.length && rec2.body.recorded === 0,
    },
    allPdfsReady: { ready: pdfRows.filter((r) => r.pdf_status === 'ready').length, of: pdfRows.length, ok: pdfRows.every((r) => r.pdf_status === 'ready') },
    maxPdfLatencyUnder30s: { maxSeconds: round(Math.max(...pdfLat) / 1000, 2), targetSeconds: PDF_TARGET_S, ok: Math.max(...pdfLat) / 1000 < PDF_TARGET_S },
    paymentFlowErrors: { failures: payFailures, ok: payFailures === 0 },
    readsStayFastDuringBurst: { p95Ms: round(pct(readLat, 95)), maxAllowedMs: READ_P95_MAX_MS, errors: readErrors.length, ok: pct(readLat, 95) < READ_P95_MAX_MS && readErrors.length === 0 },
    smallTenantCreatesNotBlocked: { p95Ms: round(pct(createLatSmall, 95)), maxAllowedMs: SMALL_CREATE_P95_MAX_MS, ok: pct(createLatSmall, 95) < SMALL_CREATE_P95_MAX_MS },
    smallTenantPdfsNotStarved: { maxSeconds: round(Math.max(...pdfLatSmall) / 1000, 2), maxAllowedSeconds: SMALL_PDF_MAX_S, ok: Math.max(...pdfLatSmall) / 1000 < SMALL_PDF_MAX_S },
  };
  const allOk = Object.values(checks).every((c: any) => c.ok);

  const results = {
    runAt: new Date().toISOString(),
    machine: { cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryGb: round(totalmem() / 1024 ** 3, 1), platform: `${platform()} ${release()}`, node: process.version },
    config: { pdfThreads: Number(process.env.PDF_THREADS ?? 3), workerConcurrency: Number(process.env.WORKER_CONCURRENCY ?? 8), dbPool: Number(process.env.DB_POOL_SIZE ?? 20), tenantCreateConcurrency: Number(process.env.TENANT_CREATE_CONCURRENCY ?? 3), apiAndWorkerStartedByScript: started },
    workload: { creates: totalCreates, bigTenant: N_BIG, smallTenants: `${N_SMALL_TENANTS} x ${N_PER_SMALL}`, concurrentRetries: N_CONCURRENT_RETRIES, lateRetries: N_LATE_RETRIES, conflictingBodies: N_CONFLICTS, readers: READERS, paymentsFull: N_PAY_FULL, paymentsPartial: `${N_PAY_PARTIAL} x 2`, paymentsWithDroppedWebhook: N_PAY_DROPPED },
    createIsolated: { note: 'Phase 0: 480 creates for one business, no webhooks, no readers (PDF worker running)', wallMs: Math.round(isoMs), throughputPerSec: round(N_BIG / (isoMs / 1000)), latencyMs: stats(isoLat) },
    create: { burstWallMs: Math.round(burstMs), throughputPerSec: round(totalCreates / (burstMs / 1000)), latencyMs: stats(createLat), bigTenantLatencyMs: stats(createLatBig), smallTenantsLatencyMs: stats(createLatSmall), statusCounts },
    reads: { baselineMs: stats(baseline), duringBurstMs: stats(readLat), errors: readErrors.length },
    payments: { ...payStats, paymentsPhaseMs: paymentsDoneMs, recorded, uniqueGatewayPayments: unique_gateway, bySource, webhookEventResults: eventResults },
    pdf: { drainMsFromBurstStart: pdfDrainMs, latencyMs: stats(pdfLat), bigTenantLatencyMs: stats(pdfLatBig), smallTenantsLatencyMs: stats(pdfLatSmall), renderMsPerPdf: stats(renderMs), targetSeconds: PDF_TARGET_S },
    invoiceStatusBreakdown: statusBreakdown,
    checks,
    allChecksPassed: allOk,
  };

  mkdirSync('docs/load-results', { recursive: true });
  writeFileSync(`docs/load-results/load-demo-${runId}.json`, JSON.stringify(results, null, 2));
  writeFileSync('docs/load-results/latest.json', JSON.stringify(results, null, 2));
  writeLoadTestMd(results);

  // ---------------------------------------------------------------- print
  console.log('\n================ LOAD DEMO RESULTS ================');
  console.log(`Machine: ${results.machine.cpus} vCPU (${results.machine.cpuModel}), ${results.machine.memoryGb} GB RAM`);
  console.log(`Phase 0 creates only: ${N_BIG} in ${results.createIsolated.wallMs} ms (${results.createIsolated.throughputPerSec}/s), p95 ${results.createIsolated.latencyMs.p95} ms`);
  console.log(`Creates: ${totalCreates} in ${results.create.burstWallMs} ms (${results.create.throughputPerSec}/s). Latency p50 ${results.create.latencyMs.p50} ms, p95 ${results.create.latencyMs.p95} ms, max ${results.create.latencyMs.max} ms. Status: ${JSON.stringify(statusCounts)}`);
  console.log(`  big tenant p50 ${results.create.bigTenantLatencyMs.p50} ms / p95 ${results.create.bigTenantLatencyMs.p95} ms; small tenants p50 ${results.create.smallTenantsLatencyMs.p50} ms / p95 ${results.create.smallTenantsLatencyMs.p95} ms`);
  console.log(`Reads during burst (${readLat.length} requests): p50 ${results.reads.duringBurstMs.p50} ms, p95 ${results.reads.duringBurstMs.p95} ms, max ${results.reads.duringBurstMs.max} ms (baseline p95 ${results.reads.baselineMs.p95} ms), errors ${readErrors.length}`);
  console.log(`Webhooks: ${payStats.webhookDeliveries} gateway deliveries + ${payStats.extraReplays} replays. Payments recorded ${recorded} == unique gateway payments ${unique_gateway}. Sources: ${JSON.stringify(bySource)}`);
  console.log(`PDF: all ready after ${pdfDrainMs} ms from burst start. Latency p50 ${round(results.pdf.latencyMs.p50 / 1000, 2)} s, p95 ${round(results.pdf.latencyMs.p95 / 1000, 2)} s, max ${round(results.pdf.latencyMs.max / 1000, 2)} s (target ${PDF_TARGET_S} s). Render p50 ${results.pdf.renderMsPerPdf.p50} ms/PDF.`);
  console.log(`Fairness: small tenants' PDF latency max ${round(results.pdf.smallTenantsLatencyMs.max / 1000, 2)} s vs big tenant max ${round(results.pdf.bigTenantLatencyMs.max / 1000, 2)} s`);
  console.log('\nChecks:');
  for (const [k, v] of Object.entries(checks)) console.log(`  ${(v as any).ok ? 'PASS' : 'FAIL'}  ${k}  ${JSON.stringify(v)}`);
  console.log(`\n${allOk ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED'}`);
  console.log('Saved docs/load-results/latest.json and docs/LOAD_TEST.md');

  await db.end();
  stopChildren();
  process.exitCode = allOk ? 0 : 1;
}

function writeLoadTestMd(r: any) {
  const path = 'docs/LOAD_TEST.md';
  const marker = '<!-- RESULTS:START -->';
  const end = '<!-- RESULTS:END -->';
  const s = (x: number) => round(x / 1000, 2);
  const block = `${marker}
### Latest run: ${r.runAt}

Machine: ${r.machine.cpus} vCPU (${r.machine.cpuModel}), ${r.machine.memoryGb} GB RAM, ${r.machine.platform}, Node ${r.machine.node}.
Postgres 16 on the same machine. API, worker, Postgres and the load generator all share these ${r.machine.cpus} vCPUs.
Config: PDF threads ${r.config.pdfThreads}, worker slots ${r.config.workerConcurrency}, API write pool ${r.config.dbPool}, per-tenant create concurrency ${r.config.tenantCreateConcurrency}.

| Measure | Result |
|---|---|
| Phase 0: 480 creates for one business, nothing else running (no webhooks/readers) | ${r.createIsolated.wallMs} ms (${r.createIsolated.throughputPerSec} creates/s), latency p50 ${r.createIsolated.latencyMs.p50} ms, p95 ${r.createIsolated.latencyMs.p95} ms |
| Main burst: invoices created at once | ${r.workload.creates} (big tenant ${r.workload.bigTenant}, small tenants ${r.workload.smallTenants}) + ${r.workload.concurrentRetries} concurrent duplicate retries |
| Burst wall time | ${r.create.burstWallMs} ms (${r.create.throughputPerSec} creates/s) |
| Create latency (client side) | p50 ${r.create.latencyMs.p50} ms, p95 ${r.create.latencyMs.p95} ms, max ${r.create.latencyMs.max} ms |
| Create latency, big tenant (480 creates queued for one business) | p50 ${r.create.bigTenantLatencyMs.p50} ms, p95 ${r.create.bigTenantLatencyMs.p95} ms |
| Create latency, small tenants during the same burst | p50 ${r.create.smallTenantsLatencyMs.p50} ms, p95 ${r.create.smallTenantsLatencyMs.p95} ms, max ${r.create.smallTenantsLatencyMs.max} ms |
| HTTP status of the 500 creates | ${JSON.stringify(r.create.statusCounts)} |
| Read latency before burst (GET /invoices, /dashboard) | p50 ${r.reads.baselineMs.p50} ms, p95 ${r.reads.baselineMs.p95} ms |
| Read latency during burst (${r.reads.duringBurstMs.n} requests, ${r.workload.readers} readers) | p50 ${r.reads.duringBurstMs.p50} ms, p95 ${r.reads.duringBurstMs.p95} ms, max ${r.reads.duringBurstMs.max} ms, errors ${r.reads.errors} |
| Webhook deliveries (incl. duplicates, shuffled) | ${r.payments.webhookDeliveries} from the mock gateway + ${r.payments.extraReplays} extra replays |
| Payments recorded vs unique gateway payments | ${r.payments.recorded} vs ${r.payments.uniqueGatewayPayments} |
| Payment sources | ${r.payments.bySource.map((b: any) => `${b.source}: ${b.n}`).join(', ')} |
| PDF queue drained (from burst start) | ${s(r.pdf.drainMsFromBurstStart)} s |
| PDF latency, created -> stored | p50 ${s(r.pdf.latencyMs.p50)} s, p95 ${s(r.pdf.latencyMs.p95)} s, max ${s(r.pdf.latencyMs.max)} s (target ${r.pdf.targetSeconds} s) |
| PDF latency, small tenants (fairness) | p50 ${s(r.pdf.smallTenantsLatencyMs.p50)} s, max ${s(r.pdf.smallTenantsLatencyMs.max)} s (big tenant max ${s(r.pdf.bigTenantLatencyMs.max)} s) |
| PDF render time per invoice (worker thread) | p50 ${r.pdf.renderMsPerPdf.p50} ms, p95 ${r.pdf.renderMsPerPdf.p95} ms |

Checks:

${Object.entries(r.checks).map(([k, v]: any) => `- ${v.ok ? 'PASS' : 'FAIL'} \`${k}\`: \`${JSON.stringify(v)}\``).join('\n')}

**${r.allChecksPassed ? 'All checks passed.' : 'Some checks failed (see above).'}** Raw output: [\`docs/load-results/latest.json\`](load-results/latest.json).
${end}`;
  let doc = existsSync(path) ? readFileSync(path, 'utf8') : `# Load test\n\n${marker}\n${end}\n`;
  if (!doc.includes(marker)) doc += `\n${marker}\n${end}\n`;
  doc = doc.replace(new RegExp(`${marker}[\\s\\S]*${end}`), block);
  writeFileSync(path, doc);
}

function stopChildren() {
  for (const c of children) {
    try {
      if (c.pid) process.kill(-c.pid, 'SIGTERM'); // whole process group
    } catch {}
  }
}

main().catch(async (e) => {
  console.error(e);
  stopChildren();
  process.exit(1);
});
