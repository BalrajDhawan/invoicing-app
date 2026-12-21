/**
 * Indian financial year runs 1 April -> 31 March.
 * Dates are evaluated in IST (UTC+05:30) so an invoice created at 00:10 IST on 1 April
 * belongs to the new year even though it is still 31 March in UTC.
 */
const IST_OFFSET_MS = 330 * 60 * 1000;

export function financialYearOf(date: Date): { startYear: number; label: string; short: string } {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const startYear = ist.getUTCMonth() >= 3 ? y : y - 1; // month 3 = April
  const end = (startYear + 1) % 100;
  return {
    startYear,
    label: `${startYear}-${String(end).padStart(2, '0')}`,
    short: `${String(startYear % 100).padStart(2, '0')}-${String(end).padStart(2, '0')}`,
  };
}

/** GST rule 46: invoice number at most 16 characters, unique per financial year. */
export const MAX_INVOICE_NUMBER_LENGTH = 16;

/**
 * "INV" + "/" + "26-27" + "/" + 6-digit sequence = 16 characters.
 * If a business ever passes 999,999 invoices in one year the sequence grows and the
 * prefix is shortened so the result still fits in 16 characters.
 */
export function formatInvoiceNumber(seq: number, date: Date, prefix = 'INV'): string {
  if (!Number.isInteger(seq) || seq < 1) throw new Error('sequence must be a positive integer');
  const fy = financialYearOf(date).short;
  const digits = String(seq).padStart(6, '0');
  const room = MAX_INVOICE_NUMBER_LENGTH - fy.length - digits.length - 2;
  const p = prefix.slice(0, Math.max(0, room));
  const out = p ? `${p}/${fy}/${digits}` : `${fy}/${digits}`;
  if (out.length > MAX_INVOICE_NUMBER_LENGTH) throw new Error(`invoice number too long: ${out}`);
  return out;
}
