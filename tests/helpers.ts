import { randomUUID } from 'node:crypto';
import { getPool, one, type Db } from '../packages/core/src/index';
import type { CreateInvoiceInput } from '../packages/shared/src/index';

export const db = (): Db => getPool();

export async function makeBusiness(opts: { plan?: 'free' | 'pro'; state?: string } = {}) {
  const b = await one<{ id: string }>(
    db(),
    `INSERT INTO businesses (name, state_code, plan_code) VALUES ($1, $2, $3) RETURNING id`,
    [`Biz ${randomUUID().slice(0, 6)}`, opts.state ?? '27', opts.plan ?? 'pro'],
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
