import {
  formatINRSafe,
  getStorage,
  many,
  one,
  pdfDataFor,
  pdfKey,
  pdfReadySeconds,
  pdfRenderSeconds,
  publicInvoiceUrl,
  sendMessage,
  track,
  type Db,
  type Job,
} from './deps';
import type { PdfPool } from './pdf-pool';

export interface HandlerCtx {
  db: Db;
  pdfPool: PdfPool;
}

export class PermanentError extends Error {}

export async function renderPdf(ctx: HandlerCtx, job: Job) {
  const { invoiceId, version } = job.payload as { invoiceId: string; version: number };
  const found = await pdfDataFor(ctx.db, invoiceId);
  if (!found) throw new PermanentError(`invoice ${invoiceId} not found`);
  const { row, data } = found;
  if (row.pdf_status === 'ready' && row.pdf_version === version) return; // already done (duplicate job)
  const { pdf, ms } = await ctx.pdfPool.render(data);
  pdfRenderSeconds.observe(ms / 1000);
  // Deterministic key + create-if-absent: a duplicate worker cannot produce a second file.
  const key = pdfKey(row.business_id, invoiceId, version);
  await getStorage().putIfAbsent(key, pdf, 'application/pdf');
  const upd = await one<{ created_at: Date; pdf_ready_at: Date }>(
    ctx.db,
    `UPDATE invoices SET pdf_status = 'ready', pdf_key = $3, pdf_ready_at = now(), pdf_render_ms = $4, pdf_error = NULL
     WHERE id = $1 AND pdf_version = $2 AND pdf_status <> 'ready'
     RETURNING created_at, pdf_ready_at`,
    [invoiceId, version, key, Math.round(ms)],
  );
  if (upd) pdfReadySeconds.observe((new Date(upd.pdf_ready_at).getTime() - new Date(upd.created_at).getTime()) / 1000);
}

/** Called when a pdf.render job is dead-lettered: surface "failed" so the user can retry. */
export async function markPdfFailed(ctx: HandlerCtx, job: Job, error: string) {
  await ctx.db.query(
    `UPDATE invoices SET pdf_status = 'failed', pdf_error = $2 WHERE id = $1 AND pdf_status = 'pending'`,
    [job.payload.invoiceId, error.slice(0, 500)],
  );
}

/** Post-create side work kept off the request path: save new items, recency, activation events. */
export async function postCreate(ctx: HandlerCtx, job: Job) {
  const p = job.payload as {
    invoiceId: string;
    userId?: string | null;
    customerId?: string;
    itemIds?: string[];
    newItems?: Array<{ name: string; hsn: string | null; unitPricePaise: number; gstRateBp: number }>;
  };
  const businessId = job.business_id!;
  if (p.customerId) {
    await ctx.db.query(`UPDATE customers SET last_used_at = now() WHERE id = $1 AND business_id = $2`, [p.customerId, businessId]);
  }
  if (p.itemIds?.length) {
    await ctx.db.query(`UPDATE items SET last_used_at = now() WHERE id = ANY($1::uuid[]) AND business_id = $2`, [p.itemIds, businessId]);
  }
  for (const it of p.newItems ?? []) {
    await ctx.db.query(
      `INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp, last_used_at)
       SELECT $1, $2, $3, $4, $5, now()
       WHERE NOT EXISTS (SELECT 1 FROM items WHERE business_id = $1 AND lower(name) = lower($2))`,
      [businessId, it.name, it.hsn, it.unitPricePaise, it.gstRateBp],
    );
  }
  // Activation is judged on the invoice's own creation time, not when this (possibly delayed) job runs.
  const stats = await one<{ n: number; biz_created: Date; inv_created: Date }>(
    ctx.db,
    `SELECT (SELECT count(*)::int FROM invoices WHERE business_id = $1 AND created_at <= i.created_at) AS n,
            (SELECT created_at FROM businesses WHERE id = $1) AS biz_created, i.created_at AS inv_created
     FROM invoices i WHERE i.id = $2`,
    [businessId, p.invoiceId],
  );
  if (!stats) return;
  if (stats.n >= 1) {
    await track(ctx.db, { businessId, userId: p.userId, name: 'first_invoice_created', props: { invoiceId: p.invoiceId } });
  }
  const weekOne = new Date(stats.inv_created).getTime() - new Date(stats.biz_created).getTime() <= 7 * 86_400_000;
  if (stats.n >= 3 && weekOne) {
    await track(ctx.db, { businessId, userId: p.userId, name: 'third_invoice_in_week_one', props: { invoiceId: p.invoiceId } });
  }
}

export async function invoiceEmail(ctx: HandlerCtx, job: Job) {
  const inv = await one<any>(
    ctx.db,
    `SELECT i.id, i.number, i.total_paise, i.customer_snapshot, i.business_snapshot, c.email AS current_email
     FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = $1`,
    [job.payload.invoiceId],
  );
  if (!inv) throw new PermanentError('invoice not found');
  await sendMessage(ctx.db, {
    businessId: job.business_id,
    invoiceId: inv.id,
    channel: 'email',
    template: 'invoice',
    recipient: inv.current_email ?? inv.customer_snapshot.email ?? null,
    subject: `Invoice ${inv.number} from ${inv.business_snapshot.name}`,
    body: `Amount ${formatINRSafe(inv.total_paise)}. View and pay: ${publicInvoiceUrl(inv.id)}`,
    dedupeKey: `email:invoice:${inv.id}:${job.payload.sendId ?? job.id}`,
  });
}

export async function paymentReceipt(ctx: HandlerCtx, job: Job) {
  const r = await one<any>(
    ctx.db,
    `SELECT p.id, p.amount_paise, i.number, i.status, u.email
     FROM payments p JOIN invoices i ON i.id = p.invoice_id
     JOIN LATERAL (SELECT email FROM users WHERE business_id = i.business_id ORDER BY created_at LIMIT 1) u ON true
     WHERE p.id = $1`,
    [job.payload.paymentId],
  );
  if (!r) return;
  await sendMessage(ctx.db, {
    businessId: job.business_id,
    invoiceId: job.payload.invoiceId,
    channel: 'email',
    template: 'payment_received',
    recipient: r.email,
    subject: `Payment received for ${r.number}`,
    body: `${formatINRSafe(r.amount_paise)} received. Invoice is now ${r.status}.`,
    dedupeKey: `receipt:${r.id}`,
  });
}

export async function reminder(ctx: HandlerCtx, job: Job) {
  const inv = await one<any>(
    ctx.db,
    `SELECT id, number, status, total_paise, amount_paid_paise, due_date, customer_snapshot, business_snapshot
     FROM invoices WHERE id = $1`,
    [job.payload.invoiceId],
  );
  if (!inv || !['sent', 'partially_paid'].includes(inv.status)) return; // paid in the meantime
  const c = inv.customer_snapshot;
  await sendMessage(ctx.db, {
    businessId: job.business_id,
    invoiceId: inv.id,
    channel: c.phone ? 'whatsapp' : 'email',
    template: `reminder_${job.payload.kind}`,
    recipient: c.phone ?? c.email ?? null,
    body: `Reminder: ${inv.number} from ${inv.business_snapshot.name}, ${formatINRSafe(inv.total_paise - inv.amount_paid_paise)} due ${inv.due_date}. Pay: ${publicInvoiceUrl(inv.id)}`,
    dedupeKey: `reminder:${inv.id}:${job.payload.kind}`,
  });
}

/** Fan out 30-day plan change notices in batches. Idempotent: only unsent notices are picked. */
export async function planNoticeFanout(ctx: HandlerCtx, job: Job) {
  const versionId = job.payload.planVersionId;
  for (;;) {
    const batch = await many<any>(
      ctx.db,
      `SELECT n.id, n.business_id, n.effective_at, pv.price_paise, pv.monthly_invoice_limit, pv.plan_code,
              (SELECT email FROM users WHERE business_id = n.business_id ORDER BY created_at LIMIT 1) AS email
       FROM plan_change_notices n JOIN plan_versions pv ON pv.id = n.plan_version_id
       WHERE n.plan_version_id = $1 AND n.sent_at IS NULL ORDER BY n.id LIMIT 500`,
      [versionId],
    );
    if (batch.length === 0) return;
    for (const n of batch) {
      await sendMessage(ctx.db, {
        businessId: n.business_id,
        channel: 'email',
        template: 'plan_change_notice',
        recipient: n.email,
        subject: `Upcoming change to your ${n.plan_code} plan`,
        body:
          `From ${new Date(n.effective_at).toDateString()}: price ${formatINRSafe(n.price_paise)}/month, ` +
          `${n.monthly_invoice_limit ?? 'unlimited'} invoices/month. Your existing invoices are not affected.`,
        dedupeKey: `plan-notice:${n.id}`,
      });
    }
    await ctx.db.query(`UPDATE plan_change_notices SET sent_at = now() WHERE id = ANY($1::bigint[])`, [batch.map((b) => b.id)]);
  }
}

/** Remove a deleted tenant's stored files (PDFs). Scheduled by the purge_business() SQL function. */
export async function purgeTenantStorage(_ctx: HandlerCtx, job: Job) {
  await getStorage().deletePrefix(`${job.payload.businessId}/`);
}

export const handlers: Record<string, (ctx: HandlerCtx, job: Job) => Promise<void>> = {
  'storage.purge_tenant': purgeTenantStorage,
  'pdf.render': renderPdf,
  'analytics.invoice_created': postCreate,
  'notify.invoice_email': invoiceEmail,
  'notify.payment_receipt': paymentReceipt,
  'notify.reminder': reminder,
  'plan.notice_fanout': planNoticeFanout,
};

