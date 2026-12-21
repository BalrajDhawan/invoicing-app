import { describe, expect, it } from 'vitest';
import { financialYearOf, formatInvoiceNumber } from '../packages/shared/src/index';

describe('invoice number format', () => {
  it('fits the 16 character GST limit', () => {
    const n = formatInvoiceNumber(123, new Date('2026-12-21T10:00:00Z'));
    expect(n).toBe('INV/26-27/000123');
    expect(n.length).toBeLessThanOrEqual(16);
  });
  it('financial year flips at midnight IST on 1 April', () => {
    // 31 Mar 2027 18:40 UTC = 1 Apr 2027 00:10 IST
    expect(financialYearOf(new Date('2027-03-31T18:40:00Z')).label).toBe('2027-28');
    expect(financialYearOf(new Date('2027-03-31T18:20:00Z')).label).toBe('2026-27');
  });
  it('shrinks the prefix instead of exceeding 16 chars for very large sequences', () => {
    const n = formatInvoiceNumber(1_234_567, new Date('2026-12-21T10:00:00Z'));
    expect(n.length).toBeLessThanOrEqual(16);
    expect(n.endsWith('/1234567')).toBe(true);
  });
});
