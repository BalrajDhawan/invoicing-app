import { z } from 'zod';
import { GST_RATES_BP } from './tax';
import { STATE_CODES } from './states';

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** GSTIN check digit (15th character): base-36 weighted sum over the first 14 characters, weights 1,2,1,2... */
export function gstinCheckDigit(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = GSTIN_CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}
export function isValidGstin(v: string): boolean {
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v) && gstinCheckDigit(v.slice(0, 14)) === v[14];
}

export const gstinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'GSTIN should look like 27ABCDE1234F1Z0 (15 characters)')
  .refine(isValidGstin, "This GSTIN's check digit is wrong. Please re-check it.");

export const stateCodeSchema = z.enum(STATE_CODES);

/** A real calendar date 'YYYY-MM-DD' (rejects 2026-02-31). */
export function isRealDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
export const isoDateSchema = z.string().refine(isRealDate, 'Enter a valid date (YYYY-MM-DD)');

/** Largest line amount accepted: ₹1,000 crore. Keeps every paise value far below 2^53. */
export const MAX_LINE_PAISE = 1_000_000_000_000; // 1e12 paise = ₹1,000 crore; qty-in-thousandths x price stays below 2^53
const threeDecimals = (q: number) => Math.abs(q * 1000 - Math.round(q * 1000)) < 1e-6;
export const gstRateSchema = z
  .number()
  .int()
  .refine((v) => (GST_RATES_BP as readonly number[]).includes(v), 'Unsupported GST rate');

export const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8, 'At least 8 characters').max(200),
  businessName: z.string().trim().min(1, 'Business name is required').max(120),
  stateCode: stateCodeSchema,
  phone: z.string().trim().max(20).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(200),
});

export const customerInputSchema = z
  .object({
    name: z.string().trim().min(1, 'Customer name is required').max(120),
    phone: z.string().trim().max(20).optional().nullable(),
    email: z.string().trim().toLowerCase().email().optional().nullable().or(z.literal('')),
    gstin: gstinSchema.optional().nullable().or(z.literal('')),
    stateCode: stateCodeSchema.optional().nullable(),
    address: z.string().trim().max(500).optional().nullable(),
  })
  // A GSTIN's first two digits are the registered state; place of supply must not contradict it.
  .refine((c) => !c.gstin || !c.stateCode || c.gstin.slice(0, 2) === c.stateCode, {
    message: "State doesn't match the GSTIN (its first two digits are the state code)",
    path: ['stateCode'],
  })
  .transform((c) => (c.gstin && !c.stateCode ? { ...c, stateCode: c.gstin.slice(0, 2) } : c));

export const itemInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  hsn: z.string().trim().max(8).optional().nullable(),
  unitPricePaise: z.number().int().min(0).max(1_000_000_000_00),
  gstRateBp: gstRateSchema,
  unit: z.string().trim().max(10).optional().nullable(),
});

export const lineInputSchema = z
  .object({
    itemId: z.string().uuid().optional().nullable(),
    description: z.string().trim().min(1, 'Item name is required').max(200),
    hsn: z.string().trim().regex(/^\d{0,8}$/, 'HSN/SAC is up to 8 digits').optional().nullable(),
    quantity: z.number().min(0.001, 'Quantity must be at least 0.001').max(1_000_000).refine(threeDecimals, 'Up to 3 decimals'),
    unitPricePaise: z.number().int().min(0).max(1_000_000_000_00),
    gstRateBp: gstRateSchema,
  })
  .refine((l) => l.quantity * l.unitPricePaise <= MAX_LINE_PAISE, { message: 'Line amount is too large', path: ['unitPricePaise'] });

export const createInvoiceSchema = z
  .object({
    customerId: z.string().uuid(),
    issueDate: isoDateSchema.optional(),
    dueDate: isoDateSchema.optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
    lines: z.array(lineInputSchema).min(1, 'Add at least one item').max(100),
    /**
     * Milliseconds the user spent on the form before submitting, measured with the client's monotonic clock
     * (performance.now()), so phone clock skew cannot corrupt it. Values over 30 minutes are dropped server-side.
     */
    formElapsedMs: z.number().int().min(0).optional(),
    draftId: z.string().uuid().optional().nullable(),
  })
  .refine((v) => !v.issueDate || !v.dueDate || v.dueDate >= v.issueDate, {
    message: 'Due date cannot be before the invoice date',
    path: ['dueDate'],
  });

export const sendInvoiceSchema = z.object({
  channels: z.array(z.enum(['link', 'whatsapp', 'email'])).default(['link']),
});

export const draftSchema = z.object({
  data: z.record(z.string(), z.unknown()),
});

export const businessSettingsSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  gstin: gstinSchema.optional().nullable().or(z.literal('')),
  stateCode: stateCodeSchema.optional(),
  address: z.string().trim().max(500).optional().nullable(),
  phone: z.string().trim().max(20).optional().nullable(),
  defaultGstRateBp: gstRateSchema.optional(),
  defaultDueDays: z.number().int().min(0).max(365).optional(),
  invoicePrefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{1,3}$/, '1-3 letters or digits')
    .optional(),
  upiId: z.string().trim().max(60).optional().nullable(),
});

export const ownerReceiptSchema = z.object({
  amountPaise: z.number().int().positive().max(MAX_LINE_PAISE * 100),
  method: z.enum(['cash', 'upi', 'bank']),
  receivedOn: isoDateSchema,
  note: z.string().trim().max(300).optional().nullable(),
});

export const customerContactSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address').optional().nullable().or(z.literal('')),
  phone: z.string().trim().max(20).optional().nullable(),
});

export const planVersionSchema = z.object({
  pricePaise: z.number().int().min(0),
  monthlyInvoiceLimit: z.number().int().positive().nullable(),
  effectiveAt: z.string().datetime(),
  features: z.record(z.string(), z.unknown()).optional(),
  note: z.string().max(500).optional(),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type CustomerInput = z.infer<typeof customerInputSchema>;
export type ItemInput = z.infer<typeof itemInputSchema>;
export type LineInputDto = z.infer<typeof lineInputSchema>;
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export type BusinessSettingsInput = z.infer<typeof businessSettingsSchema>;
export type PlanVersionInput = z.infer<typeof planVersionSchema>;
