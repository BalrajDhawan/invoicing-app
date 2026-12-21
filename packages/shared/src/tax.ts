import { roundDiv } from './money';

/** GST rates in basis points (1800 = 18%). Includes post-2025 slabs and legacy slabs. */
export const GST_RATES_BP = [0, 25, 300, 500, 1200, 1800, 2800, 4000] as const;
export type GstRateBp = (typeof GST_RATES_BP)[number];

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

/** Tax is computed and rounded per line (half-up to the paisa), then summed. */
export function computeInvoice(
  lines: LineInput[],
  businessState: string,
  customerState: string | null | undefined,
): ComputedInvoice {
  const supplyType = supplyTypeFor(businessState, customerState);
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
