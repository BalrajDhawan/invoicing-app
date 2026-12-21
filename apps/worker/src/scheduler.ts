import { enqueue, getGateway, logger, one, PRIORITY, reapExpiredLeases, reconcile, reconcileFromWatermark, type Db } from '@inv/core';

/**
 * Periodic tasks. Every worker runs this loop; a task runs only on the worker that wins the
 * atomic UPDATE on scheduler_runs, so each task runs once per interval across the fleet.
 */
async function claimRun(db: Db, name: string, everySeconds: number): Promise<boolean> {
  const r = await one(
    db,
    `INSERT INTO scheduler_runs (name, last_run_at) VALUES ($1, now())
     ON CONFLICT (name) DO UPDATE SET last_run_at = now()
     WHERE scheduler_runs.last_run_at < now() - make_interval(secs => $2)
     RETURNING name`,
    [name, everySeconds],
  );
  return !!r;
}

export const TASKS: Array<{ name: string; every: number; run: (db: Db) => Promise<unknown> }> = [
  { name: 'reap_leases', every: 10, run: (db) => reapExpiredLeases(db) },
  {
    // Safety net: an invoice whose PDF is still pending after 60 s gets its job re-enqueued (deduped).
    name: 'pdf_safety_net',
    every: 30,
    run: async (db) => {
      const r = await db.query(
        `INSERT INTO jobs (kind, business_id, payload, priority, dedupe_key)
         SELECT 'pdf.render', i.business_id, jsonb_build_object('invoiceId', i.id, 'version', i.pdf_version), 0,
                'pdf:' || i.id || ':v' || i.pdf_version
         FROM invoices i
         WHERE i.pdf_status = 'pending' AND i.created_at < now() - interval '60 seconds'
           AND i.created_at > now() - interval '2 days'
         ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING`,
      );
      return r.rowCount;
    },
  },
  {
    // From the last successful watermark (minus overlap) to now; the watermark only advances on success,
    // so a worker or gateway outage of any length is caught up. Recording is idempotent.
    name: 'reconcile_payments',
    every: 300,
    run: (db) => reconcileFromWatermark(db, getGateway()),
  },
  {
    // Belt and braces: a daily sweep of the last 7 days, independent of the watermark.
    name: 'reconcile_daily_sweep',
    every: 86_400,
    run: (db) => reconcile(db, getGateway(), { from: new Date(Date.now() - 7 * 86_400_000), to: new Date() }),
  },
  {
    // Reminders (Pro feature): 2 days before due, on the due date, 3 and 7 days after.
    name: 'payment_reminders',
    every: 3600,
    run: async (db) => {
      const rows = await db.query(
        `SELECT i.id, i.business_id,
                CASE WHEN i.due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date + 2 THEN 'due_soon'
                     WHEN i.due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date THEN 'due_today'
                     WHEN i.due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 3 THEN 'overdue_3'
                     WHEN i.due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - 7 THEN 'overdue_7' END AS kind
         FROM invoices i JOIN businesses b ON b.id = i.business_id
         WHERE i.status IN ('sent','partially_paid') AND b.plan_code = 'pro'
           AND i.due_date IN ((now() AT TIME ZONE 'Asia/Kolkata')::date + 2, (now() AT TIME ZONE 'Asia/Kolkata')::date,
                              (now() AT TIME ZONE 'Asia/Kolkata')::date - 3, (now() AT TIME ZONE 'Asia/Kolkata')::date - 7)`,
      );
      for (const r of rows.rows) {
        await enqueue(db, {
          kind: 'notify.reminder',
          businessId: r.business_id,
          payload: { invoiceId: r.id, kind: r.kind },
          priority: PRIORITY.bulk,
          dedupeKey: `reminder:${r.id}:${r.kind}`,
        });
      }
      return rows.rowCount;
    },
  },
  {
    name: 'plan_notice_safety_net',
    every: 600,
    run: async (db) => {
      const r = await db.query(`SELECT DISTINCT plan_version_id FROM plan_change_notices WHERE sent_at IS NULL`);
      for (const row of r.rows) {
        await enqueue(db, {
          kind: 'plan.notice_fanout',
          payload: { planVersionId: row.plan_version_id },
          priority: PRIORITY.bulk,
          dedupeKey: `plan-notice:${row.plan_version_id}`,
        });
      }
      return r.rowCount;
    },
  },
  {
    name: 'cleanup',
    every: 3600,
    run: async (db) => {
      await db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '30 days'`);
      await db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - interval '7 days'`);
      await db.query(`DELETE FROM outbox WHERE published_at < now() - interval '7 days'`);
      await db.query(`DELETE FROM sessions WHERE expires_at < now()`);
      await db.query(`DELETE FROM invoice_drafts WHERE updated_at < now() - interval '30 days'`);
    },
  },
];

export async function schedulerTick(db: Db) {
  for (const t of TASKS) {
    try {
      if (await claimRun(db, t.name, t.every)) {
        const out = await t.run(db);
        if (out && (typeof out === 'object' || (typeof out === 'number' && out > 0))) {
          logger.info({ task: t.name, out }, 'scheduled task ran');
        }
      }
    } catch (err) {
      logger.error({ err, task: t.name }, 'scheduled task failed; will retry in 30 s');
      // claimRun stamped the run before executing; move the stamp back so a failed run retries soon
      // instead of waiting a whole interval.
      await db
        .query(`UPDATE scheduler_runs SET last_run_at = now() - make_interval(secs => $2) + interval '30 seconds' WHERE name = $1`, [t.name, t.every])
        .catch(() => {});
    }
  }
}
