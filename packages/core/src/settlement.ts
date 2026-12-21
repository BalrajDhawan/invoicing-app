import type { InvoiceStatus } from '@inv/shared';

/**
 * One rule for an invoice's payment status, used by gateway payments, refunds and owner-recorded receipts.
 *   paid      gateway-confirmed payments cover the total (directive 4: only the gateway can make it "paid")
 *   received  gateway + owner-recorded (cash/UPI/bank) cover the total: "Received (recorded by owner)"
 *   partially_paid  something was received, by either route
 *   sent / issued   nothing received yet
 */
export function settlementStatus(args: {
  current: InvoiceStatus;
  totalPaise: number;
  gatewayPaise: number;
  ownerPaise: number;
  sentAt: Date | string | null;
}): InvoiceStatus {
  const { current, totalPaise, gatewayPaise, ownerPaise, sentAt } = args;
  if (current === 'void') return 'void';
  if (gatewayPaise >= totalPaise && totalPaise > 0) return 'paid';
  if (gatewayPaise + ownerPaise >= totalPaise && gatewayPaise + ownerPaise > 0) return 'received';
  if (gatewayPaise + ownerPaise > 0) return 'partially_paid';
  return sentAt ? 'sent' : 'issued';
}
