import type { Db, Queryable } from './db';
import { withTx, many } from './db';
import { enqueue, PRIORITY } from './queue';

export async function writeOutbox(
  q: Queryable,
  e: { businessId: string | null; topic: string; aggregateId?: string | null; payload?: Record<string, unknown> },
) {
  await q.query(`INSERT INTO outbox (business_id, topic, aggregate_id, payload) VALUES ($1, $2, $3, $4)`, [
    e.businessId,
    e.topic,
    e.aggregateId ?? null,
    JSON.stringify(e.payload ?? {}),
  ]);
}

/**
 * Topic -> jobs fan-out. In production the relay publishes to SQS/SNS instead; here the queue lives in
 * the same database, so "publish" and "mark published" commit together (exactly-once enqueue).
 */
const ROUTES: Record<string, (row: OutboxRow) => Parameters<typeof enqueue>[1][]> = {
  'invoice.created': (r) => [
    {
      kind: 'pdf.render',
      businessId: r.business_id,
      payload: { invoiceId: r.aggregate_id, version: r.payload.pdfVersion ?? 1 },
      priority: PRIORITY.interactive,
      dedupeKey: `pdf:${r.aggregate_id}:v${r.payload.pdfVersion ?? 1}`,
    },
    {
      kind: 'analytics.invoice_created',
      businessId: r.business_id,
      payload: { ...r.payload, invoiceId: r.aggregate_id },
      priority: PRIORITY.bulk,
    },
  ],
  'invoice.sent': (r) =>
    (r.payload.channels ?? []).includes('email')
      ? [
          {
            kind: 'notify.invoice_email',
            businessId: r.business_id,
            payload: { invoiceId: r.aggregate_id, sendId: r.payload.sendId ?? null },
            priority: PRIORITY.interactive,
            // One email per explicit "send by email" request (a re-send is a new request), never two for one request.
            dedupeKey: `email:invoice:${r.aggregate_id}:${r.payload.sendId ?? r.id}`,
          },
        ]
      : [],
  'payment.recorded': (r) => [
    {
      kind: 'notify.payment_receipt',
      businessId: r.business_id,
      payload: { invoiceId: r.aggregate_id, paymentId: r.payload.paymentId },
      priority: PRIORITY.bulk,
      dedupeKey: `receipt:${r.payload.paymentId}`,
    },
  ],
  'plan.version_scheduled': (r) => [
    {
      kind: 'plan.notice_fanout',
      businessId: null,
      payload: { planVersionId: r.payload.planVersionId },
      priority: PRIORITY.bulk,
      dedupeKey: `plan-notice:${r.payload.planVersionId}`,
    },
  ],
};

interface OutboxRow {
  id: number;
  business_id: string | null;
  topic: string;
  aggregate_id: string | null;
  payload: any;
}

/** Relay one batch. Returns number of outbox rows published. Safe to run from many workers. */
export async function relayOutboxBatch(db: Db, batchSize = 200): Promise<number> {
  return withTx(db, async (tx) => {
    const rows = await many<OutboxRow>(
      tx,
      `SELECT id, business_id, topic, aggregate_id, payload FROM outbox
       WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (rows.length === 0) return 0;
    for (const row of rows) {
      const route = ROUTES[row.topic];
      if (!route) continue;
      for (const job of route(row)) await enqueue(tx, job);
    }
    await tx.query(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
    return rows.length;
  });
}
