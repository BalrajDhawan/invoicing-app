import { roundDiv } from './money';

/** GST rates in basis points (1800 = 18%). Includes post-2025 slabs and legacy slabs. */
export const GST_RATES_BP = [0, 25, 300, 500, 1200, 1800, 2800, 4000] as const;
export type GstRateBp = (typeof GST_RATES_BP)[number];

/**
 * Rates offered in the UI, ascending. GST 2.0 (rates rationalised from 22 Sep 2025): main slabs 0, 5, 18, 40 %,
 * plus 0.25 % and 3 % for specific goods. 12 % and 28 % are legacy and listed separately as "Older rates".
 */
export const GST_RATE_OPTIONS_BP = [0, 25, 300, 500, 1800, 4000] as const;
export const GST_LEGACY_RATES_BP = [1200, 2800] as const;

export type DocumentType = 'tax_invoice' | 'bill_of_supply';
/** A supplier without a GSTIN is not registered under GST: it cannot charge GST and issues a Bill of Supply. */
export function documentTypeFor(businessGstin: string | null | undefined): DocumentType {
  return businessGstin && businessGstin.trim() ? 'tax_invoice' : 'bill_of_supply';
}
export function documentTitle(t: DocumentType) {
  return t === 'tax_invoice' ? 'TAX INVOICE' : 'BILL OF SUPPLY';
}

export interface LineInput {
  description: string;
  hsn?: string | null;
  /** Up to 3 decimals, e.g. 1.5 kg */
  quantity: number;
  unitPricePaise: number;
  gstRateBp: number;
}

export interface ComputedLine extends LineInput {
  position: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}

export interface ComputedInvoice {
  documentType: DocumentType;
  supplyType: 'intra' | 'inter';
  lines: ComputedLine[];
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  taxPaise: number;
  totalPaise: number;
}

/**
 * Same state (or unregistered customer with no state given) => CGST + SGST, each half the rate.
 * Different state => IGST at the full rate.
 */
export function supplyTypeFor(businessState: string, customerState: string | null | undefined): 'intra' | 'inter' {
  if (!customerState) return 'intra';
  return customerState === businessState ? 'intra' : 'inter';
}

/** Quantity -> integer thousandths, avoids float drift in qty * price. */
export function quantityToMilli(quantity: number): number {
  const milli = Math.round(quantity * 1000);
  if (!Number.isSafeInteger(milli) || milli <= 0) throw new Error(`invalid quantity ${quantity}`);
  return milli;
}

/**
 * Tax is computed and rounded per line (half-up to the paisa), then summed.
 * documentType 'bill_of_supply' (unregistered supplier) charges no GST at all: every line's rate is 0.
 */
export function computeInvoice(
  lines: LineInput[],
  businessState: string,
  customerState: string | null | undefined,
  documentType: DocumentType = 'tax_invoice',
): ComputedInvoice {
  const supplyType = supplyTypeFor(businessState, customerState);
  if (documentType === 'bill_of_supply') lines = lines.map((l) => ({ ...l, gstRateBp: 0 }));
  const computed: ComputedLine[] = lines.map((line, i) => {
    if (!Number.isInteger(line.unitPricePaise) || line.unitPricePaise < 0) {
      throw new Error('unitPricePaise must be a non-negative integer');
    }
    const taxablePaise = roundDiv(quantityToMilli(line.quantity) * line.unitPricePaise, 1000);
    let cgstPaise = 0;
    let sgstPaise = 0;
    let igstPaise = 0;
    if (supplyType === 'intra') {
      cgstPaise = roundDiv(taxablePaise * line.gstRateBp, 20000);
      sgstPaise = cgstPaise;
    } else {
      igstPaise = roundDiv(taxablePaise * line.gstRateBp, 10000);
    }
    return {
      ...line,
      position: i + 1,
      taxablePaise,
      cgstPaise,
      sgstPaise,
      igstPaise,
      totalPaise: taxablePaise + cgstPaise + sgstPaise + igstPaise,
    };
  });
  const sum = (k: keyof ComputedLine) => computed.reduce((acc, l) => acc + (l[k] as number), 0);
  const subtotalPaise = sum('taxablePaise');
  const cgstPaise = sum('cgstPaise');
  const sgstPaise = sum('sgstPaise');
  const igstPaise = sum('igstPaise');
  const taxPaise = cgstPaise + sgstPaise + igstPaise;
  return {
    documentType,
    supplyType,
    lines: computed,
    subtotalPaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    taxPaise,
    totalPaise: subtotalPaise + taxPaise,
  };
}

export function formatRate(bp: number): string {
  return `${(bp / 100).toString()}%`;
}
