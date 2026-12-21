import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  businessSettingsSchema,
  createInvoiceSchema,
  customerContactSchema,
  ownerReceiptSchema,
  customerInputSchema,
  draftSchema,
  itemInputSchema,
  sendInvoiceSchema,
} from '@inv/shared';
import {
  AppError,
  requeueMissingPdf,
  cancelInvoice,
  creditNoteFor,
  ownerReceiptsForInvoice,
  recordOwnerReceipt,
  createInvoice,
  dashboard,
  effectivePlan,
  enqueue,
  exportCsv,
  getInvoice,
  getPool,
  getReadPool,
  getStorage,
  invoiceCreateSeconds,
  listInvoices,
  many,
  notFound,
  one,
  paymentsForInvoice,
  PRIORITY,
  sendInvoice,
  usageThisMonth,
  escapeLike,
  withTx,
} from '@inv/core';
import { auth, requireAuth } from '../context';
import { KeyedLimiter } from '../limiter';

const tenantCreateLimiter = new KeyedLimiter(Number(process.env.TENANT_CREATE_CONCURRENCY ?? 3), 5000);

const uuid = z.string().uuid();

export async function appRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth);

  // ---------------- Business settings & plan ----------------
  app.patch('/business', async (req) => {
    const a = auth(req);
    const s = businessSettingsSchema.parse(req.body);
    if (s.gstin) {
      // A GSTIN's first two digits are the state of registration.
      const cur = await one<{ state_code: string }>(getPool(), `SELECT state_code FROM businesses WHERE id = $1`, [a.businessId]);
      const state = s.stateCode ?? cur!.state_code;
      if (s.gstin.slice(0, 2) !== state) {
        throw new AppError(400, 'gstin_state_mismatch', "The GSTIN's first two digits must match your state code.", { stateCode: state });
      }
    }
    const map: Record<string, string> = {
      name: 'name',
      gstin: 'gstin',
      stateCode: 'state_code',
      address: 'address',
      phone: 'phone',
      defaultGstRateBp: 'default_gst_rate_bp',
      defaultDueDays: 'default_due_days',
      invoicePrefix: 'invoice_prefix',
      upiId: 'upi_id',
    };
    const sets: string[] = [];
    const params: unknown[] = [a.businessId];
    for (const [k, col] of Object.entries(map)) {
      const v = (s as any)[k];
      if (v !== undefined) sets.push(`${col} = $${params.push(v === '' ? null : v)}`);
    }
    if (sets.length) await getPool().query(`UPDATE businesses SET ${sets.join(', ')} WHERE id = $1`, params);
    return { ok: true };
  });

  app.get('/plan', async (req) => {
    const a = auth(req);
    const db = getPool();
    const plan = await effectivePlan(db, a.businessId);
    const upcoming = await many(
      db,
      `SELECT pv.plan_code, pv.price_paise, pv.monthly_invoice_limit, pv.effective_at, n.created_at AS noticed_at
       FROM plan_change_notices n JOIN plan_versions pv ON pv.id = n.plan_version_id
       WHERE n.business_id = $1 AND pv.effective_at > now() ORDER BY pv.effective_at`,
      [a.businessId],
    );
    return { ...plan, usedThisMonth: await usageThisMonth(db, a.businessId), upcomingChanges: upcoming };
  });

  /** Self-serve plan switch (billing is out of scope; this simulates a successful upgrade/downgrade). */
  app.post('/plan', async (req) => {
    const a = auth(req);
    const { planCode } = z.object({ planCode: z.enum(['free', 'pro']) }).parse(req.body);
    await withTx(getPool(), async (tx) => {
      await tx.query(`UPDATE businesses SET plan_code = $2 WHERE id = $1`, [a.businessId, planCode]);
      // Joining a plan that already has a scheduled change: the business is told now, at the moment it joins
      // (the plan page shows it before switching), so nobody gets less notice than the time they chose the plan.
      await tx.query(
        `INSERT INTO plan_change_notices (business_id, plan_version_id, effective_at)
         SELECT $1, id, effective_at FROM plan_versions WHERE plan_code = $2 AND effective_at > now()
         ON CONFLICT DO NOTHING`,
        [a.businessId, planCode],
      );
    });
    return { ok: true, planCode };
  });

  // ---------------- Customers ----------------
  app.get('/customers', async (req) => {
    const a = auth(req);
    const { q = '', limit = 8 } = z
      .object({ q: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(50).optional() })
      .parse(req.query);
    const rows = await many(
      getPool(),
      `SELECT id, name, phone, email, gstin, state_code AS "stateCode", address FROM customers
       WHERE business_id = $1 AND NOT is_sample AND ($2 = '' OR lower(name) LIKE $3 OR phone LIKE $3)
       ORDER BY last_used_at DESC NULLS LAST, created_at DESC, name LIMIT $4`,
      [a.businessId, q, `%${escapeLike(q.toLowerCase())}%`, limit],
    );
    return { items: rows };
  });

  app.post('/customers', async (req, reply) => {
    const a = auth(req);
    const c = customerInputSchema.parse(req.body);
    const row = await one(
      getPool(),
      `INSERT INTO customers (business_id, name, phone, email, gstin, state_code, address, last_used_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())
       RETURNING id, name, phone, email, gstin, state_code AS "stateCode", address`,
      [a.businessId, c.name, c.phone || null, c.email || null, c.gstin || null, c.stateCode ?? null, c.address || null],
    );
    return reply.status(201).send(row);
  });

  /** Update a customer's contact details (e.g. add an email so an invoice can be emailed). */
  app.patch('/customers/:id', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const c = customerContactSchema.parse(req.body ?? {});
    const row = await one(
      getPool(),
      `UPDATE customers SET email = CASE WHEN $3::boolean THEN $4 ELSE email END,
              phone = CASE WHEN $5::boolean THEN $6 ELSE phone END
       WHERE id = $1 AND business_id = $2
       RETURNING id, name, phone, email, gstin, state_code AS "stateCode", address`,
      [id, a.businessId, c.email !== undefined, c.email || null, c.phone !== undefined, c.phone || null],
    );
    if (!row) throw notFound('Customer');
    return row;
  });

  // ---------------- Items ----------------
  app.get('/items', async (req) => {
    const a = auth(req);
    const { q = '', limit = 8 } = z
      .object({ q: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(50).optional() })
      .parse(req.query);
    const rows = await many(
      getPool(),
      `SELECT id, name, hsn, unit_price_paise AS "unitPricePaise", gst_rate_bp AS "gstRateBp", unit FROM items
       WHERE business_id = $1 AND ($2 = '' OR lower(name) LIKE $3)
       ORDER BY last_used_at DESC NULLS LAST, created_at DESC, name LIMIT $4`,
      [a.businessId, q, `%${escapeLike(q.toLowerCase())}%`, limit],
    );
    return { items: rows };
  });

  app.post('/items', async (req, reply) => {
    const a = auth(req);
    const it = itemInputSchema.parse(req.body);
    const row = await one(
      getPool(),
      `INSERT INTO items (business_id, name, hsn, unit_price_paise, gst_rate_bp, unit, last_used_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       RETURNING id, name, hsn, unit_price_paise AS "unitPricePaise", gst_rate_bp AS "gstRateBp", unit`,
      [a.businessId, it.name, it.hsn || null, it.unitPricePaise, it.gstRateBp, it.unit || null],
    );
    return reply.status(201).send(row);
  });

  // ---------------- Drafts (autosave, unnumbered) ----------------
  app.get('/drafts', async (req) => {
    const a = auth(req);
    const rows = await many(
      getPool(),
      `SELECT id, data, updated_at AS "updatedAt" FROM invoice_drafts
       WHERE business_id = $1 AND updated_at > now() - interval '30 days' ORDER BY updated_at DESC LIMIT 10`,
      [a.businessId],
    );
    return { items: rows };
  });

  app.get('/drafts/:id', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const row = await one(
      getPool(),
      `SELECT id, data, updated_at AS "updatedAt" FROM invoice_drafts WHERE id = $1 AND business_id = $2`,
      [id, a.businessId],
    );
    if (!row) throw notFound('Draft');
    return row;
  });

  app.put('/drafts/:id', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const { data } = draftSchema.parse(req.body);
    const r = await getPool().query(
      `INSERT INTO invoice_drafts (id, business_id, data) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now() WHERE invoice_drafts.business_id = $2`,
      [id, a.businessId, JSON.stringify(data)],
    );
    if (r.rowCount === 0) throw notFound('Draft');
    return { ok: true, savedAt: new Date().toISOString() };
  });

  app.delete('/drafts/:id', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    await getPool().query(`DELETE FROM invoice_drafts WHERE id = $1 AND business_id = $2`, [id, a.businessId]);
    return { ok: true };
  });

  // ---------------- Invoices ----------------
  app.post('/invoices', async (req, reply) => {
    const a = auth(req);
    const t0 = performance.now();
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 100) {
      throw new AppError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (8-100 chars).');
    }
    const input = createInvoiceSchema.parse(req.body);
    // Creates for one business serialize on its counter row anyway; letting at most a few into the
    // database at a time keeps pool connections free for other tenants and for reads.
    const result = await tenantCreateLimiter.run(a.businessId, () =>
      createInvoice(getPool(), { businessId: a.businessId, userId: a.userId, idempotencyKey: key, input }),
    );
    invoiceCreateSeconds.observe((performance.now() - t0) / 1000);
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    return reply.status(201).send(result.invoice);
  });

  app.get('/invoices', async (req) => {
    const a = auth(req);
    const q = z
      .object({
        status: z.enum(['issued', 'sent', 'partially_paid', 'received', 'paid', 'void', 'overdue', 'unpaid']).optional(),
        q: z.string().max(100).optional(),
        before: z.string().max(100).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(req.query);
    return listInvoices(getReadPool(), a.businessId, { status: q.status, search: q.q, before: q.before, limit: q.limit });
  });

  app.get('/invoices/export.csv', async (req, reply) => {
    // Export is always available, on every plan, including after a downgrade.
    const a = auth(req);
    const csv = await exportCsv(getReadPool(), a.businessId);
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="invoices.csv"`);
    return csv;
  });

  app.get('/invoices/:id', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const inv = await getInvoice(getPool(), a.businessId, id, { withLines: true });
    if (!inv) throw notFound('Invoice');
    const payments = await paymentsForInvoice(getPool(), id);
    const cn = inv.status === 'void' ? await creditNoteFor(getPool(), id) : null;
    const receipts = await ownerReceiptsForInvoice(getPool(), id);
    // Current contact details (the invoice keeps its immutable snapshot; sending uses the latest email).
    const contact = await one<{ email: string | null; phone: string | null }>(getPool(), `SELECT email, phone FROM customers WHERE id = $1 AND business_id = $2`, [
      inv.customer.id,
      a.businessId,
    ]);
    return {
      ...inv,
      customerContact: { email: contact?.email ?? inv.customer.email, phone: contact?.phone ?? inv.customer.phone },
      ownerReceipts: receipts.map((r: any) => ({
        id: r.id,
        amountPaise: r.amount_paise,
        method: r.method,
        receivedOn: r.received_on,
        note: r.note,
        recordedAt: r.created_at,
      })),
      creditNote: cn ? { number: cn.number, reason: cn.reason, createdAt: cn.created_at } : null,
      payments: payments.map((p: any) => ({
        id: p.id,
        amountPaise: p.amount_paise,
        method: p.method,
        source: p.source,
        capturedAt: p.captured_at,
        gatewayPaymentId: p.gateway_payment_id,
        overpaid: p.overpaid,
        status: p.status,
        mismatchReason: p.mismatch_reason,
        refundedPaise: p.refunded_paise,
      })),
    };
  });

  app.post('/invoices/:id/send', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const body = sendInvoiceSchema.parse(req.body ?? {});
    const r = await sendInvoice(getPool(), {
      businessId: a.businessId,
      userId: a.userId,
      invoiceId: id,
      channels: body.channels,
    });
    if (r.createToSendMs !== null) req.log.info({ invoiceId: id, createToSendMs: r.createToSendMs }, 'invoice sent');
    return r;
  });

  /** Download. Reading is never gated by plan. 202 while the PDF is still being prepared. */
  app.get('/invoices/:id/pdf', async (req, reply) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const row = await one<any>(
      getPool(),
      `SELECT number, pdf_status, pdf_key FROM invoices WHERE id = $1 AND business_id = $2`,
      [id, a.businessId],
    );
    if (!row) throw notFound('Invoice');
    if (row.pdf_status !== 'ready' || !row.pdf_key) {
      return reply.status(202).send({ pdfStatus: row.pdf_status, message: 'PDF is being prepared' });
    }
    const buf = await getStorage().get(row.pdf_key);
    if (!buf) {
      await requeueMissingPdf(getPool(), id);
      return reply.status(202).send({ pdfStatus: 'pending', message: 'PDF is being prepared' });
    }
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `inline; filename="${row.number.replace(/\//g, '-')}.pdf"`);
    return reply.send(buf);
  });

  app.post('/invoices/:id/pdf/retry', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const row = await one<any>(
      getPool(),
      `UPDATE invoices SET pdf_status = 'pending', pdf_error = NULL WHERE id = $1 AND business_id = $2 AND pdf_status = 'failed'
       RETURNING pdf_version`,
      [id, a.businessId],
    );
    if (row) {
      await enqueue(getPool(), {
        kind: 'pdf.render',
        businessId: a.businessId,
        payload: { invoiceId: id, version: row.pdf_version },
        priority: PRIORITY.interactive,
        dedupeKey: `pdf:${id}:v${row.pdf_version}`,
      });
    }
    return { ok: true };
  });

  /** Cash / UPI / bank transfer received outside the gateway, recorded by the owner. Never makes the invoice "paid". */
  app.post('/invoices/:id/receipts', async (req, reply) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const b = ownerReceiptSchema.parse(req.body ?? {});
    const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    if (b.receivedOn > todayIst) throw new AppError(400, 'invalid_date', 'The date received cannot be in the future.');
    const r = await recordOwnerReceipt(getPool(), { businessId: a.businessId, userId: a.userId, invoiceId: id, ...b });
    return reply.status(201).send(r);
  });

  app.post('/invoices/:id/cancel', async (req) => {
    const a = auth(req);
    const id = uuid.parse((req.params as any).id);
    const { reason } = z.object({ reason: z.string().trim().min(3, 'Give a short reason').max(200) }).parse(req.body ?? {});
    return cancelInvoice(getPool(), { businessId: a.businessId, invoiceId: id, reason });
  });

  app.get('/dashboard', async (req) => {
    const a = auth(req);
    return dashboard(getReadPool(), a.businessId);
  });

  // Activation stats for this business (time-to-send etc.).
  app.get('/activation', async (req) => {
    const a = auth(req);
    const rows = await many(
      getPool(),
      `SELECT name, props, created_at AS "createdAt" FROM events WHERE business_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [a.businessId],
    );
    return { events: rows };
  });

}
