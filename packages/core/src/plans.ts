import type { Db, Queryable } from './db';
import { one, withTx } from './db';
import { writeOutbox } from './outbox';

export const NOTICE_DAYS = 30;
const DAY_MS = 86_400_000;

export interface PlanTerms {
  pricePaise: number;
  monthlyInvoiceLimit: number | null;
  /** Feature flags (branding, reminders, users...). Removing or changing one is a change too. */
  features?: Record<string, unknown>;
}

const sameFeatures = (a: Record<string, unknown> = {}, b: Record<string, unknown> = {}) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export interface EffectivePlan extends PlanTerms {
  planCode: string;
  versionId: number;
  features: Record<string, unknown>;
  effectiveAt: Date;
}

export class PlanChangeRejected extends Error {
  constructor(message: string, public readonly earliestAllowed: Date) {
    super(message);
  }
}

/**
 * Directive 5: any price or limit change for existing users needs 30 days' notice.
 * Pure function so the rule is unit-testable. A change is anything that differs from the terms
 * that would otherwise apply at effectiveAt. It applies to decreases too (the directive says "any").
 */
export function validatePlanChange(args: {
  current: PlanTerms | null;
  proposed: PlanTerms & { effectiveAt: Date };
  now: Date;
  affectedBusinesses: number;
}): { ok: true; changed: boolean } {
  const { current, proposed, now, affectedBusinesses } = args;
  const changed =
    !current ||
    current.pricePaise !== proposed.pricePaise ||
    current.monthlyInvoiceLimit !== proposed.monthlyInvoiceLimit ||
    (proposed.features !== undefined && !sameFeatures(current.features, proposed.features));
  if (!changed) return { ok: true, changed: false };
  if (affectedBusinesses === 0) return { ok: true, changed: true };
  const earliest = new Date(now.getTime() + NOTICE_DAYS * DAY_MS);
  if (proposed.effectiveAt.getTime() < earliest.getTime()) {
    throw new PlanChangeRejected(
      `Price/limit changes for ${affectedBusinesses} existing businesses need ${NOTICE_DAYS} days' notice. ` +
        `Earliest effective date: ${earliest.toISOString()}`,
      earliest,
    );
  }
  return { ok: true, changed: true };
}

/** The version in force for a plan at a given time. */
export async function planVersionAt(q: Queryable, planCode: string, at: Date) {
  return one<{
    id: number;
    price_paise: number;
    monthly_invoice_limit: number | null;
    features: Record<string, unknown>;
    effective_at: Date;
  }>(
    q,
    `SELECT id, price_paise, monthly_invoice_limit, features, effective_at FROM plan_versions
     WHERE plan_code = $1 AND effective_at <= $2 ORDER BY effective_at DESC LIMIT 1`,
    [planCode, at],
  );
}

export async function effectivePlan(q: Queryable, businessId: string, at = new Date()): Promise<EffectivePlan> {
  const b = await one<{ plan_code: string }>(q, `SELECT plan_code FROM businesses WHERE id = $1`, [businessId]);
  if (!b) throw new Error('business not found');
  const v = await planVersionAt(q, b.plan_code, at);
  if (!v) throw new Error(`no plan version for ${b.plan_code}`);
  return {
    planCode: b.plan_code,
    versionId: v.id,
    pricePaise: v.price_paise,
    monthlyInvoiceLimit: v.monthly_invoice_limit,
    features: v.features,
    effectiveAt: v.effective_at,
  };
}

/** Schedule a new plan version. Rejected unless it respects the notice rule; schedules notices otherwise. */
export async function schedulePlanVersion(
  db: Db,
  planCode: string,
  input: PlanTerms & { effectiveAt: Date; note?: string; features?: Record<string, unknown> },
  now = new Date(),
) {
  return withTx(db, async (tx) => {
    // Serialize plan changes per plan.
    await tx.query(`SELECT 1 FROM plans WHERE code = $1 FOR UPDATE`, [planCode]);
    const current = await planVersionAt(tx, planCode, input.effectiveAt);
    const affected = await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM businesses WHERE plan_code = $1`, [
      planCode,
    ]);
    const res = validatePlanChange({
      current: current
        ? { pricePaise: current.price_paise, monthlyInvoiceLimit: current.monthly_invoice_limit, features: current.features }
        : null,
      proposed: input,
      now,
      affectedBusinesses: affected!.n,
    });
    if (!res.changed) return { planVersionId: current!.id, noticesScheduled: 0, changed: false };
    const v = await one<{ id: number }>(
      tx,
      `INSERT INTO plan_versions (plan_code, price_paise, monthly_invoice_limit, features, effective_at, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        planCode,
        input.pricePaise,
        input.monthlyInvoiceLimit,
        JSON.stringify(input.features ?? current?.features ?? {}),
        input.effectiveAt,
        input.note ?? null,
      ],
    );
    const notices = await tx.query(
      `INSERT INTO plan_change_notices (business_id, plan_version_id, effective_at)
       SELECT id, $1, $2 FROM businesses WHERE plan_code = $3
       ON CONFLICT DO NOTHING`,
      [v!.id, input.effectiveAt, planCode],
    );
    await writeOutbox(tx, {
      businessId: null,
      topic: 'plan.version_scheduled',
      payload: { planVersionId: v!.id, planCode },
    });
    return { planVersionId: v!.id, noticesScheduled: notices.rowCount ?? 0, changed: true };
  });
}

/** Current IST month, 'YYYY-MM'. */
export function usagePeriod(d = new Date()): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}

export async function usageThisMonth(q: Queryable, businessId: string) {
  const r = await one<{ invoices_created: number }>(
    q,
    `SELECT invoices_created FROM usage_counters WHERE business_id = $1 AND period = $2`,
    [businessId, usagePeriod()],
  );
  return r?.invoices_created ?? 0;
}
