import type { FastifyInstance } from 'fastify';
import {
  requeueMissingPdf, createCheckout, creditNoteFor, getGateway, getInvoiceRow, getLines, getPool, getStorage, notFound, toDto, verifyPublicToken, one } from '@inv/core';

/** Customer-facing routes. Access is by unguessable signed token only; no login. */
export async function publicRoutes(app: FastifyInstance) {
  app.get('/invoices/:token', async (req, reply) => {
    const id = verifyPublicToken((req.params as any).token);
    if (!id) throw notFound('Invoice');
    const db = getPool();
    const row = await getInvoiceRow(db, null, id);
    if (!row) throw notFound('Invoice');
    const dto = toDto(row, await getLines(db, id));
    const b = row.business_snapshot;
    reply.header('cache-control', 'private, no-store');
    return {
      invoice: { ...dto, publicUrl: undefined },
      business: { name: b.name, gstin: b.gstin, address: b.address, stateCode: b.stateCode, phone: b.phone, upiId: b.upiId },
      customerAddress: row.customer_snapshot.address ?? null,
      creditNoteNumber: row.status === 'void' ? ((await creditNoteFor(db, id))?.number ?? null) : null,
      showBranding: row.show_branding,
    };
  });

  app.post('/invoices/:token/checkout', async (req) => {
    return createCheckout(getPool(), getGateway(), (req.params as any).token);
  });

  app.get('/invoices/:token/pdf', async (req, reply) => {
    const id = verifyPublicToken((req.params as any).token);
    if (!id) throw notFound('Invoice');
    const row = await one<any>(getPool(), `SELECT number, pdf_status, pdf_key FROM invoices WHERE id = $1`, [id]);
    if (!row) throw notFound('Invoice');
    if (row.pdf_status !== 'ready') return reply.status(202).send({ pdfStatus: row.pdf_status });
    const buf = await getStorage().get(row.pdf_key);
    if (!buf) {
      await requeueMissingPdf(getPool(), id);
      return reply.status(202).send({ pdfStatus: 'pending', message: 'PDF is being prepared' });
    }
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `inline; filename="${row.number.replace(/\//g, '-')}.pdf"`);
    return reply.send(buf);
  });

  /** Lightweight status poll for the public page after paying. */
  app.get('/invoices/:token/status', async (req) => {
    const id = verifyPublicToken((req.params as any).token);
    if (!id) throw notFound('Invoice');
    const row = await one<any>(
      getPool(),
      `SELECT status, total_paise, amount_paid_paise, pdf_status FROM invoices WHERE id = $1`,
      [id],
    );
    if (!row) throw notFound('Invoice');
    return {
      status: row.status,
      amountPaidPaise: row.amount_paid_paise,
      amountDuePaise: Math.max(0, row.total_paise - row.amount_paid_paise),
      pdfStatus: row.pdf_status,
    };
  });
}
