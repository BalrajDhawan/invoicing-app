import type { Queryable } from './db';

/** Product analytics events (activation funnel). Once-only events are deduped by a partial unique index. */
export async function track(
  q: Queryable,
  e: { businessId: string | null; userId?: string | null; name: string; props?: Record<string, unknown> },
) {
  await q.query(
    `INSERT INTO events (business_id, user_id, name, props) VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_id, name) WHERE name IN ('signup','first_invoice_created','third_invoice_in_week_one') DO NOTHING`,
    [e.businessId, e.userId ?? null, e.name, JSON.stringify(e.props ?? {})],
  );
}
