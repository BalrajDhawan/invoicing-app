import { describe, expect, it } from 'vitest';
import { computeInvoice, roundDiv, rupeesToPaise, formatINR } from '../packages/shared/src/index';

describe('tax math', () => {
  it('same state -> CGST + SGST, each half the rate', () => {
    const r = computeInvoice([{ description: 'A', quantity: 1, unitPricePaise: 100000, gstRateBp: 1800 }], '27', '27');
    expect(r.supplyType).toBe('intra');
    expect(r.cgstPaise).toBe(9000);
    expect(r.sgstPaise).toBe(9000);
    expect(r.igstPaise).toBe(0);
    expect(r.totalPaise).toBe(118000);
  });

  it('different state -> IGST at the full rate', () => {
    const r = computeInvoice([{ description: 'A', quantity: 1, unitPricePaise: 100000, gstRateBp: 1800 }], '27', '29');
    expect(r.supplyType).toBe('inter');
    expect(r.igstPaise).toBe(18000);
    expect(r.cgstPaise + r.sgstPaise).toBe(0);
    expect(r.totalPaise).toBe(118000);
  });

  it('customer without a state is treated as intra-state (B2C, same place of supply)', () => {
    expect(computeInvoice([{ description: 'A', quantity: 1, unitPricePaise: 100, gstRateBp: 500 }], '27', null).supplyType).toBe('intra');
  });

  it('rounds per line, half-up to the paisa, and fractional quantities do not drift', () => {
    // 1.5 x 333.33 = 499.995 -> 500.00 taxable; 5% split = 12.50 each
    const r = computeInvoice([{ description: 'A', quantity: 1.5, unitPricePaise: 33333, gstRateBp: 500 }], '07', '07');
    expect(r.lines[0].taxablePaise).toBe(50000);
    expect(r.cgstPaise).toBe(1250);
    // 0.1 * 3 style float traps
    const r2 = computeInvoice([{ description: 'B', quantity: 0.3, unitPricePaise: 10, gstRateBp: 0 }], '07', '07');
    expect(r2.lines[0].taxablePaise).toBe(3);
  });

  it('odd amounts: CGST and SGST are each rounded, total stays consistent', () => {
    const r = computeInvoice([{ description: 'A', quantity: 1, unitPricePaise: 101, gstRateBp: 1800 }], '27', '27');
    // 101 * 9% = 9.09 -> 9 each
    expect(r.cgstPaise).toBe(9);
    expect(r.totalPaise).toBe(101 + 18);
  });

  it('sums multiple lines with different rates', () => {
    const r = computeInvoice(
      [
        { description: 'A', quantity: 2, unitPricePaise: 64900, gstRateBp: 500 },
        { description: 'B', quantity: 1, unitPricePaise: 72000, gstRateBp: 1200 },
        { description: 'C', quantity: 3, unitPricePaise: 15000, gstRateBp: 0 },
      ],
      '27',
      '24',
    );
    expect(r.subtotalPaise).toBe(129800 + 72000 + 45000);
    expect(r.igstPaise).toBe(6490 + 8640);
    expect(r.totalPaise).toBe(r.subtotalPaise + r.igstPaise);
  });

  it('helpers', () => {
    expect(roundDiv(5, 2)).toBe(3);
    expect(roundDiv(4, 3)).toBe(1);
    expect(rupeesToPaise('1,250.5')).toBe(125050);
    expect(rupeesToPaise('abc')).toBeNull();
    expect(formatINR(12345678)).toBe('₹1,23,456.78');
  });
});
