import { formatINR, MAX_LINE_PAISE, rupeesToPaise } from '@inv/shared';
import type { Customer } from './types';

export interface LineState {
  key: string;
  itemId: string | null;
  description: string;
  hsn: string | null;
  quantity: string;
  price: string; // rupees, as typed
  gstRateBp: number;
}

export interface DraftData {
  customer: Customer | null;
  lines: LineState[];
  notes: string;
  issueDate: string;
  dueDate: string;
}

// ---- Field validation used while typing and on submit (never silently treat bad input as ₹0) ----
const NUMBERISH = /^-?\d*\.?\d*$/;

export function quantityError(raw: string): string | null {
  const t = raw.trim();
  if (!t) return 'Enter a quantity';
  if (!NUMBERISH.test(t) || t === '.' || t === '-') return 'Enter a number, e.g. 2 or 1.5';
  if (!(Number(t) > 0)) return 'Quantity must be more than 0';
  if (!/^\d+(\.\d{1,3})?$/.test(t) && !/^\d*\.\d{1,3}$/.test(t)) return 'Use up to 3 decimals';
  return null;
}

export function priceError(raw: string): string | null {
  const t = raw.replace(/[,\s₹]/g, '');
  if (!t) return 'Enter a price, e.g. 450 or 99.50';
  if (!NUMBERISH.test(t) || t === '.' || t === '-') return 'Enter a number, e.g. 450 or 99.50';
  if (t.startsWith('-')) return 'Price cannot be negative';
  if (rupeesToPaise(t) === null) return 'Use up to 2 decimals (paise), e.g. 99.50';
  return null;
}

/** Hard limit per line (fits the money type with lots of room). */
export function lineAmountError(qtyRaw: string, priceRaw: string): string | null {
  if (quantityError(qtyRaw) || priceError(priceRaw)) return null;
  const p = rupeesToPaise(priceRaw)!;
  return Number(qtyRaw) * p > MAX_LINE_PAISE ? `This line is over the maximum of ${formatINR(MAX_LINE_PAISE)}` : null;
}

/** "Are you sure?" thresholds: a line over ₹10,00,000 or an invoice over ₹1 crore. */
export const LARGE_LINE_PAISE = 10_00_000_00;
export const LARGE_INVOICE_PAISE = 1_00_00_000_00;

/** Lines the owner has started (any text or price), counted the same everywhere. */
export function startedLines(d: DraftData) {
  return d.lines.filter((l) => l.description.trim() || l.price.trim());
}

/** Label for a draft: customer, else first item name, else its amount. No GST is added for a Bill of Supply. */
export function draftSummary(d: DraftData, billOfSupply = false) {
  const lines = startedLines(d);
  const total = lines.reduce((acc, l) => {
    if (quantityError(l.quantity) || priceError(l.price)) return acc;
    const p = rupeesToPaise(l.price)!;
    return acc + Math.round(Number(l.quantity) * p * (1 + (billOfSupply ? 0 : l.gstRateBp) / 10000));
  }, 0);
  const firstItem = lines.find((l) => l.description.trim())?.description.trim();
  const title = d.customer?.name ?? firstItem ?? `Draft for ${formatINR(total)}`;
  return { title, items: lines.length, total };
}

export function timeAgo(ts: number | string) {
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
