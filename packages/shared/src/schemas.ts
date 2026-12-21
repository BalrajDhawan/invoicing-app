import { z } from 'zod';
import { GST_RATES_BP } from './tax';
import { STATE_CODES } from './states';

export const gstinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'GSTIN should look like 27ABCDE1234F1Z5');

export const stateCodeSchema = z.enum(STATE_CODES);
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

export const customerInputSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required').max(120),
  phone: z.string().trim().max(20).optional().nullable(),
  email: z.string().trim().toLowerCase().email().optional().nullable().or(z.literal('')),
  gstin: gstinSchema.optional().nullable().or(z.literal('')),
  stateCode: stateCodeSchema.optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
});

export const itemInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  hsn: z.string().trim().max(8).optional().nullable(),
  unitPricePaise: z.number().int().min(0).max(1_000_000_000_00),
  gstRateBp: gstRateSchema,
  unit: z.string().trim().max(10).optional().nullable(),
});

export const lineInputSchema = z.object({
  itemId: z.string().uuid().optional().nullable(),
  description: z.string().trim().min(1, 'Item name is required').max(200),
  hsn: z.string().trim().max(8).optional().nullable(),
  quantity: z.number().positive().max(1_000_000),
  unitPricePaise: z.number().int().min(0).max(1_000_000_000_00),
  gstRateBp: gstRateSchema,
});

export const createInvoiceSchema = z.object({
  customerId: z.string().uuid(),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  lines: z.array(lineInputSchema).min(1, 'Add at least one item').max(100),
  /** Client-side timestamp (ms) when the user started the form; used for time-to-send. */
  startedAt: z.number().int().positive().optional(),
  draftId: z.string().uuid().optional().nullable(),
});

export const sendInvoiceSchema = z.object({
  channels: z.array(z.enum(['link', 'whatsapp', 'email'])).default(['link']),
  startedAt: z.number().int().positive().optional(),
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

export const planVersionSchema = z.object({
  pricePaise: z.number().int().min(0),
  monthlyInvoiceLimit: z.number().int().positive().nullable(),
  effectiveAt: z.string().datetime(),
  note: z.string().max(500).optional(),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type CustomerInput = z.infer<typeof customerInputSchema>;
export type ItemInput = z.infer<typeof itemInputSchema>;
export type LineInputDto = z.infer<typeof lineInputSchema>;
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export type BusinessSettingsInput = z.infer<typeof businessSettingsSchema>;
export type PlanVersionInput = z.infer<typeof planVersionSchema>;
