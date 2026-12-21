import { randomUUID } from 'node:crypto';
import { getPool, one, type Db } from '../packages/core/src/index';
import type { CreateInvoiceInput } from '../packages/shared/src/index';

export const db = (): Db => getPool();

/** A GST-registered business by default (pass gstin: null for an unregistered one that issues Bills of Supply). */
export async function makeBusiness(opts: { plan?: 'free' | 'pro'; state?: string; gstin?: string | null } = {}) {
  const b = await one<{ id: string }>(
    db(),
    `INSERT INTO businesses (name, state_code, plan_code, gstin) VALUES ($1, $2, $3, $4) RETURNING id`,
    [`Biz ${randomUUID().slice(0, 6)}`, opts.state ?? '27', opts.plan ?? 'pro', opts.gstin === undefined ? '27ABCDE1234F1Z0' : opts.gstin],
  );
  const c = await one<{ id: string }>(
    db(),
    `INSERT INTO customers (business_id, name, state_code, phone) VALUES ($1, 'Cust', $2, '9876543210') RETURNING id`,
    [b!.id, opts.state ?? '27'],
  );
  return { businessId: b!.id, customerId: c!.id };
}

export function invoiceInput(customerId: string, overrides: Partial<CreateInvoiceInput> = {}): CreateInvoiceInput {
  return {
    customerId,
    lines: [{ description: 'Widget', quantity: 2, unitPricePaise: 10000, gstRateBp: 1800 }],
    ...overrides,
  };
}

export const key = () => `k-${randomUUID()}`;
