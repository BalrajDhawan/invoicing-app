/** All money is integer paise. 1 rupee = 100 paise. */

/** Integer division rounding half away from zero (half-up for positives). */
export function roundDiv(numerator: number, denominator: number): number {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator)) {
    throw new Error(`roundDiv expects integers, got ${numerator}/${denominator}`);
  }
  if (denominator <= 0) throw new Error('denominator must be positive');
  const sign = numerator < 0 ? -1 : 1;
  const n = Math.abs(numerator);
  const q = Math.floor(n / denominator);
  const r = n - q * denominator;
  return sign * (r * 2 >= denominator ? q + 1 : q);
}

/** Parse a user-typed rupee amount ("1,250.5") into paise. Returns null if invalid. */
export function rupeesToPaise(input: string | number): number | null {
  const s = String(input).replace(/[,\s₹]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** 123456 -> "₹1,234.56" (Indian digit grouping). */
export function formatINR(paise: number): string {
  return inrFormatter.format(paise / 100);
}

/** 123456 -> "1,234.56" without currency symbol. */
export function formatAmount(paise: number): string {
  return new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
    paise / 100,
  );
}

export function paiseToRupeesString(paise: number): string {
  return (paise / 100).toFixed(2);
}
