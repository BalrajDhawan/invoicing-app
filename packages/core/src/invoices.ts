import { createHash, randomUUID } from 'node:crypto';
import {
  computeInvoice,
  financialYearOf,
  formatInvoiceNumber,
  formatINR,
  type CreateInvoiceInput,
  type InvoiceDto,
  type PdfInvoiceData,
} from '@inv/shared';
import type { Db, Queryable } from './db';
import { many, one, withTx } from './db';
import { AppError, notFound } from './errors';
import { writeOutbox } from './outbox';
import { effectivePlan, usagePeriod } from './plans';
import { publicInvoiceUrl } from './auth';
import { track } from './events';

/** Canonical JSON (sorted keys) so the same body always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as any)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function requestHash(body: CreateInvoiceInput): string {
  // startedAt/draftId are client bookkeeping, not part of the invoice content.
  const { startedAt: _s, draftId: _d, ...content } = body;
  return createHash('sha256').update(canonical(content)).digest('hex');
}

/** Today's date in IST as YYYY-MM-DD. */
export function todayIST(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function addDays(isoDate: string, days: number) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface CreateResult {
  invoice: InvoiceDto;
  replayed: boolean;
}

/**
 * The synchronous create path. One transaction:
 *   idempotency key -> lines + outbox (FK deferred) -> plan limit counter -> FY counter (gapless number) -> invoice.
 * Nothing here waits on PDF rendering, email or any external service.
 */
export async function createInvoice(
  db: Db,
  args: { businessId: string; userId?: string | null; idempotencyKey: string; input: CreateInvoiceInput },
): Promise<CreateResult> {
  const { businessId, idempotencyKey, input } = args;
  const hash = requestHash(input);

  const created = await withTx(db, async (tx) => {
    // 1. Idempotency. A concurrent request with the same key blocks on this insert until the first commits.
    const claimed = await one(
      tx,
      `INSERT INTO idempotency_keys (business_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (business_id, key) DO NOTHING RETURNING key`,
      [businessId, idempotencyKey, hash],
    );
    if (!claimed) {
      const existing = await one<{ request_hash: string; invoice_id: string }>(
        tx,
        `SELECT request_hash, invoice_id FROM idempotency_keys WHERE business_id = $1 AND key = $2`,
        [businessId, idempotencyKey],
      );
      if (!existing || existing.request_hash !== hash) {
        throw new AppError(
          409,
          'idempotency_key_reused',
          'This Idempotency-Key was already used with a different request body.',
        );
      }
      return { replayedId: existing.invoice_id as string };
    }

    // 2. Tenant-scoped reads.
    const biz = await one<any>(tx, `SELECT * FROM businesses WHERE id = $1`, [businessId]);
    if (!biz) throw notFound('Business');
    const customer = await one<any>(tx, `SELECT * FROM customers WHERE id = $1 AND business_id = $2`, [
      input.customerId,
      businessId,
    ]);
    if (!customer) throw notFound('Customer');

    // 3. Everything that does not need the number happens first: totals, lines (FK deferred to COMMIT),
    //    idempotency link, outbox. The per-business counter rows are locked last, so the critical
    //    section that serializes one business's creates is only: usage counter, FY counter, invoice insert, COMMIT.
    const plan = await effectivePlan(tx, businessId);
    const totals = computeInvoice(input.lines, biz.state_code, customer.state_code);
    const issueDate = input.issueDate ?? todayIST();
    const dueDate = input.dueDate === undefined ? addDays(issueDate, biz.default_due_days) : input.dueDate;
    const fy = financialYearOf(new Date(issueDate + 'T06:30:00Z'));
    const invoiceId = randomUUID();

    const L = totals.lines;
    await tx.query(
      `INSERT INTO invoice_lines (invoice_id, business_id, position, item_id, description, hsn, quantity,
         unit_price_paise, gst_rate_bp, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise)
       SELECT $1, $2, * FROM unnest($3::int[], $4::uuid[], $5::text[], $6::text[], $7::numeric[], $8::bigint[],
         $9::int[], $10::bigint[], $11::bigint[], $12::bigint[], $13::bigint[], $14::bigint[])`,
      [
        invoiceId,
        businessId,
        L.map((l) => l.position),
        L.map((_, i) => input.lines[i].itemId ?? null),
        L.map((l) => l.description),
        L.map((l) => l.hsn ?? null),
        L.map((l) => l.quantity),
        L.map((l) => l.unitPricePaise),
        L.map((l) => l.gstRateBp),
        L.map((l) => l.taxablePaise),
        L.map((l) => l.cgstPaise),
        L.map((l) => l.sgstPaise),
        L.map((l) => l.igstPaise),
        L.map((l) => l.totalPaise),
      ],
    );
    await tx.query(`UPDATE idempotency_keys SET invoice_id = $3 WHERE business_id = $1 AND key = $2`, [
      businessId,
      idempotencyKey,
      invoiceId,
    ]);
    await writeOutbox(tx, {
      businessId,
      topic: 'invoice.created',
      aggregateId: invoiceId,
      payload: {
        pdfVersion: 1,
        userId: args.userId ?? null,
        newItems: input.lines.filter((l) => !l.itemId).map((l) => ({
          name: l.description,
          hsn: l.hsn ?? null,
          unitPricePaise: l.unitPricePaise,
          gstRateBp: l.gstRateBp,
        })),
        itemIds: input.lines.filter((l) => l.itemId).map((l) => l.itemId),
        customerId: customer.id,
      },
    });

    if (input.draftId) {
      await tx.query(`DELETE FROM invoice_drafts WHERE id = $1 AND business_id = $2`, [input.draftId, businessId]);
    }

    // 4. Plan limit gates creation only. Counter row is upserted in this transaction (rolled back on failure).
    const usage = await one<{ invoices_created: number }>(
      tx,
      `INSERT INTO usage_counters (business_id, period, invoices_created) VALUES ($1, $2, 1)
       ON CONFLICT (business_id, period) DO UPDATE SET invoices_created = usage_counters.invoices_created + 1
       RETURNING invoices_created`,
      [businessId, usagePeriod()],
    );
    if (plan.monthlyInvoiceLimit !== null && usage!.invoices_created > plan.monthlyInvoiceLimit) {
      throw new AppError(
        402,
        'plan_limit_reached',
        `The ${plan.planCode} plan allows ${plan.monthlyInvoiceLimit} new invoices a month. ` +
          `Your existing invoices stay available to view, download and share.`,
        { limit: plan.monthlyInvoiceLimit, used: usage!.invoices_created - 1 },
      );
    }

    // 5. Gapless number: row lock on (business, fy) held until commit; rollback returns the number.
    const counter = await one<{ last_seq: number }>(
      tx,
      `INSERT INTO invoice_counters (business_id, fy, last_seq) VALUES ($1, $2, 1)
       ON CONFLICT (business_id, fy) DO UPDATE SET last_seq = invoice_counters.last_seq + 1
       RETURNING last_seq`,
      [businessId, fy.label],
    );
    const seq = counter!.last_seq;
    const number = formatInvoiceNumber(seq, new Date(issueDate + 'T06:30:00Z'), biz.invoice_prefix);

    const businessSnapshot = {
      name: biz.name,
      gstin: biz.gstin,
      address: biz.address,
      stateCode: biz.state_code,
      phone: biz.phone,
      upiId: biz.upi_id,
    };
    const customerSnapshot = {
      name: customer.name,
      gstin: customer.gstin,
      address: customer.address,
      stateCode: customer.state_code,
      phone: customer.phone,
      email: customer.email,
    };
    await tx.query(
      `INSERT INTO invoices (id, business_id, customer_id, fy, seq, number, issue_date, due_date, supply_type,
         business_snapshot, customer_snapshot, subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_paise,
         notes, show_branding, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        invoiceId,
        businessId,
        customer.id,
        fy.label,
        seq,
        number,
        issueDate,
        dueDate,
        totals.supplyType,
        JSON.stringify(businessSnapshot),
        JSON.stringify(customerSnapshot),
        totals.subtotalPaise,
        totals.cgstPaise,
        totals.sgstPaise,
        totals.igstPaise,
        totals.totalPaise,
        input.notes ?? null,
        plan.features.branding !== false,
        input.startedAt ? new Date(input.startedAt) : null,
      ],
    );
    return { invoiceId };
  });

  const id = ('replayedId' in created ? created.replayedId : created.invoiceId) as string;
  const invoice = await getInvoice(db, businessId, id, { withLines: true });
  if (!invoice) throw notFound('Invoice');
  return { invoice, replayed: 'replayedId' in created };
}

const INVOICE_COLUMNS = `i.id, i.number, i.status, i.issue_date, i.due_date, i.supply_type, i.customer_id,
  i.customer_snapshot, i.business_snapshot, i.subtotal_paise, i.cgst_paise, i.sgst_paise, i.igst_paise,
  i.total_paise, i.amount_paid_paise, i.notes, i.pdf_status, i.pdf_ready_at, i.created_at, i.sent_at, i.paid_at,
  i.show_branding, i.business_id, i.pdf_key, i.pdf_version, i.started_at`;

export function toDto(r: any, lines?: any[]): InvoiceDto {
  const c = r.customer_snapshot;
  const due = r.total_paise - r.amount_paid_paise;
  const overdue =
    !!r.due_date && r.due_date < todayIST() && (r.status === 'sent' || r.status === 'partially_paid' || r.status === 'issued');
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    overdue,
    issueDate: r.issue_date,
    dueDate: r.due_date,
    supplyType: r.supply_type,
    customer: {
      id: r.customer_id,
      name: c.name,
      phone: c.phone ?? null,
      email: c.email ?? null,
      gstin: c.gstin ?? null,
      stateCode: c.stateCode ?? null,
    },
    subtotalPaise: r.subtotal_paise,
    cgstPaise: r.cgst_paise,
    sgstPaise: r.sgst_paise,
    igstPaise: r.igst_paise,
    totalPaise: r.total_paise,
    amountPaidPaise: r.amount_paid_paise,
    amountDuePaise: Math.max(0, due),
    notes: r.notes,
    pdfStatus: r.pdf_status,
    pdfReadyAt: r.pdf_ready_at ? new Date(r.pdf_ready_at).toISOString() : null,
    publicUrl: publicInvoiceUrl(r.id),
    createdAt: new Date(r.created_at).toISOString(),
    sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null,
    lines: lines?.map((l) => ({
      position: l.position,
      description: l.description,
      hsn: l.hsn,
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      gstRateBp: l.gst_rate_bp,
      taxablePaise: l.taxable_paise,
      cgstPaise: l.cgst_paise,
      sgstPaise: l.sgst_paise,
      igstPaise: l.igst_paise,
      totalPaise: l.total_paise,
    })),
  };
}

export async function getInvoiceRow(q: Queryable, businessId: string | null, id: string) {
  return one<any>(
    q,
    `SELECT ${INVOICE_COLUMNS} FROM invoices i WHERE i.id = $1 ${businessId ? 'AND i.business_id = $2' : ''}`,
    businessId ? [id, businessId] : [id],
  );
}

export async function getLines(q: Queryable, invoiceId: string) {
  return many(q, `SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY position`, [invoiceId]);
}

export async function getInvoice(
  q: Queryable,
  businessId: string,
  id: string,
  opts: { withLines?: boolean } = {},
): Promise<InvoiceDto | null> {
  const r = await getInvoiceRow(q, businessId, id);
  if (!r) return null;
  return toDto(r, opts.withLines ? await getLines(q, id) : undefined);
}

export async function listInvoices(
  q: Queryable,
  businessId: string,
  opts: { status?: string; search?: string; before?: string; limit?: number },
) {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const params: unknown[] = [businessId];
  const where = ['i.business_id = $1'];
  if (opts.status === 'overdue') {
    where.push(`i.status IN ('issued','sent','partially_paid') AND i.due_date < $${params.push(todayIST())}`);
  } else if (opts.status === 'unpaid') {
    where.push(`i.status IN ('issued','sent','partially_paid')`);
  } else if (opts.status) {
    where.push(`i.status = $${params.push(opts.status)}`);
  }
  if (opts.search) {
    params.push(`%${opts.search.toLowerCase()}%`);
    where.push(`(lower(i.number) LIKE $${params.length} OR lower(i.customer_snapshot->>'name') LIKE $${params.length})`);
  }
  if (opts.before) {
    // Keyset pagination cursor: "<created_at ISO>|<id>"
    const [ts, id] = opts.before.split('|');
    params.push(ts, id);
    where.push(`(i.created_at, i.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(limit + 1);
  const rows = await many(
    q,
    `SELECT ${INVOICE_COLUMNS} FROM invoices i WHERE ${where.join(' AND ')}
     ORDER BY i.created_at DESC, i.id DESC LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => toDto(r)),
    nextCursor: rows.length > limit && last ? `${new Date(last.created_at).toISOString()}|${last.id}` : null,
  };
}

export async function dashboard(q: Queryable, businessId: string) {
  const month = usagePeriod();
  const today = todayIST();
  const stats = await one<any>(
    q,
    `SELECT
       count(*) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')::int AS invoices_this_month,
       COALESCE(sum(total_paise) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'), 0)::bigint AS billed_this_month,
       COALESCE(sum(total_paise - amount_paid_paise) FILTER (WHERE status IN ('issued','sent','partially_paid')), 0)::bigint AS outstanding,
       count(*) FILTER (WHERE status IN ('issued','sent','partially_paid') AND due_date < $2)::int AS overdue_count,
       COALESCE(sum(total_paise - amount_paid_paise) FILTER (WHERE status IN ('issued','sent','partially_paid') AND due_date < $2), 0)::bigint AS overdue_amount,
       count(*)::int AS total_invoices
     FROM invoices WHERE business_id = $1`,
    [businessId, today],
  );
  const collected = await one<{ s: number }>(
    q,
    `SELECT COALESCE(sum(amount_paise), 0)::bigint AS s FROM payments
     WHERE business_id = $1 AND captured_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`,
    [businessId],
  );
  const plan = await effectivePlan(q, businessId);
  const usage = await one<{ invoices_created: number }>(
    q,
    `SELECT invoices_created FROM usage_counters WHERE business_id = $1 AND period = $2`,
    [businessId, month],
  );
  const recent = await listInvoices(q, businessId, { limit: 5 });
  return {
    invoicesThisMonth: stats.invoices_this_month,
    billedThisMonthPaise: stats.billed_this_month,
    collectedThisMonthPaise: collected!.s,
    outstandingPaise: stats.outstanding,
    overdueCount: stats.overdue_count,
    overdueAmountPaise: stats.overdue_amount,
    totalInvoices: stats.total_invoices,
    plan: {
      code: plan.planCode,
      monthlyInvoiceLimit: plan.monthlyInvoiceLimit,
      usedThisMonth: usage?.invoices_created ?? 0,
      pricePaise: plan.pricePaise,
    },
    recent: recent.items,
  };
}

export function whatsappLink(phone: string | null, text: string) {
  const digits = (phone ?? '').replace(/\D/g, '');
  const intl = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${intl}?text=${encodeURIComponent(text)}`;
}

export function shareMessage(inv: InvoiceDto, businessName: string) {
  return (
    `Hi ${inv.customer.name}, here is invoice ${inv.number} from ${businessName} for ${formatINR(inv.totalPaise)}.` +
    ` View and pay: ${inv.publicUrl}`
  );
}

/**
 * "Send": marks the invoice sent (issued -> sent; later states are left alone), queues email if asked,
 * returns the share links. Recording time-to-send for the activation metric.
 */
export async function sendInvoice(
  db: Db,
  args: { businessId: string; userId?: string | null; invoiceId: string; channels: string[]; startedAt?: number },
) {
  return withTx(db, async (tx) => {
    const r = await one<any>(
      tx,
      `UPDATE invoices SET status = CASE WHEN status = 'issued' THEN 'sent' ELSE status END,
              sent_at = COALESCE(sent_at, now())
       WHERE id = $1 AND business_id = $2 AND status <> 'void'
       RETURNING id, sent_at, started_at, created_at, (xmax = 0) AS inserted`,
      [args.invoiceId, args.businessId],
    );
    if (!r) throw notFound('Invoice');
    const row = await getInvoiceRow(tx, args.businessId, args.invoiceId);
    const inv = toDto(row);
    const started = args.startedAt ? new Date(args.startedAt) : r.started_at ? new Date(r.started_at) : null;
    const sentAt = new Date(r.sent_at);
    const createToSendMs = started ? Math.max(0, sentAt.getTime() - started.getTime()) : null;
    await writeOutbox(tx, {
      businessId: args.businessId,
      topic: 'invoice.sent',
      aggregateId: args.invoiceId,
      payload: { channels: args.channels },
    });
    await track(tx, {
      businessId: args.businessId,
      userId: args.userId,
      name: 'invoice_sent',
      props: { invoiceId: args.invoiceId, channels: args.channels, createToSendMs },
    });
    const text = shareMessage(inv, row.business_snapshot.name);
    return {
      invoice: inv,
      publicUrl: inv.publicUrl,
      whatsappUrl: whatsappLink(inv.customer.phone, text),
      emailQueued: args.channels.includes('email') && !!inv.customer.email,
      shareText: text,
      createToSendMs,
    };
  });
}

/** Data for the PDF template (from the immutable snapshots). */
export async function pdfDataFor(q: Queryable, invoiceId: string): Promise<{ row: any; data: PdfInvoiceData } | null> {
  const row = await getInvoiceRow(q, null, invoiceId);
  if (!row) return null;
  const lines = await getLines(q, invoiceId);
  const dto = toDto(row, lines);
  const b = row.business_snapshot;
  const c = row.customer_snapshot;
  return {
    row,
    data: {
      number: dto.number,
      issueDate: dto.issueDate,
      dueDate: dto.dueDate,
      supplyType: dto.supplyType,
      business: { name: b.name, gstin: b.gstin, address: b.address, stateCode: b.stateCode, phone: b.phone },
      customer: { name: c.name, gstin: c.gstin, address: c.address, stateCode: c.stateCode, phone: c.phone },
      lines: dto.lines!,
      subtotalPaise: dto.subtotalPaise,
      cgstPaise: dto.cgstPaise,
      sgstPaise: dto.sgstPaise,
      igstPaise: dto.igstPaise,
      totalPaise: dto.totalPaise,
      amountPaidPaise: 0, // the PDF is the tax invoice; payment status is shown on the live page
      notes: dto.notes,
      showBranding: row.show_branding,
    },
  };
}

export async function exportCsv(q: Queryable, businessId: string): Promise<string> {
  const rows = await many<any>(
    q,
    `SELECT number, issue_date, due_date, status, customer_snapshot->>'name' AS customer,
            customer_snapshot->>'gstin' AS gstin, subtotal_paise, cgst_paise, sgst_paise, igst_paise,
            total_paise, amount_paid_paise
     FROM invoices WHERE business_id = $1 ORDER BY fy, seq`,
    [businessId],
  );
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rupees = (p: number) => (p / 100).toFixed(2);
  const header = 'number,issue_date,due_date,status,customer,customer_gstin,taxable,cgst,sgst,igst,total,paid';
  return [
    header,
    ...rows.map((r) =>
      [
        r.number,
        r.issue_date,
        r.due_date,
        r.status,
        r.customer,
        r.gstin,
        rupees(r.subtotal_paise),
        rupees(r.cgst_paise),
        rupees(r.sgst_paise),
        rupees(r.igst_paise),
        rupees(r.total_paise),
        rupees(r.amount_paid_paise),
      ]
        .map(esc)
        .join(','),
    ),
  ].join('\n');
}

/**
 * The PDF row says "ready" but the file is gone (e.g. ephemeral disk on free hosting was wiped).
 * Put the invoice back to pending and re-enqueue the same deterministic version.
 */
export async function requeueMissingPdf(q: Queryable, invoiceId: string) {
  const r = await one<{ business_id: string; pdf_version: number }>(
    q,
    `UPDATE invoices SET pdf_status = 'pending' WHERE id = $1 RETURNING business_id, pdf_version`,
    [invoiceId],
  );
  if (!r) return;
  await q.query(
    `INSERT INTO jobs (kind, business_id, payload, priority, dedupe_key) VALUES ('pdf.render', $1, $2, 0, $3)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING`,
    [r.business_id, JSON.stringify({ invoiceId, version: r.pdf_version }), `pdf:${invoiceId}:v${r.pdf_version}`],
  );
}
