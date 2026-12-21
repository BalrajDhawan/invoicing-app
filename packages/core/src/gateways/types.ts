export interface GatewayPayment {
  id: string;
  orderId: string;
  amountPaise: number;
  currency: string;
  status: 'captured' | 'authorized' | 'failed' | 'refunded';
  method: string | null;
  /** Notes we attached to the order (invoiceId, businessId, orderRef). Trusted only from a signed webhook or the gateway API. */
  notes: Record<string, string>;
  createdAt: Date;
}

export interface GatewayRefund {
  id: string;
  paymentId: string;
  amountPaise: number;
  currency: string;
  createdAt: Date;
}

export interface GatewayDispute {
  id: string;
  paymentId: string;
  amountPaise: number;
  status: string;
}

export interface GatewayEvent {
  eventId: string;
  type: string; // payment.captured | payment.authorized | payment.failed | order.paid | refund.processed | payment.dispute.* ...
  payment: GatewayPayment | null;
  refund: GatewayRefund | null;
  dispute: GatewayDispute | null;
  raw: unknown;
}

export interface PaymentGateway {
  readonly name: 'mock' | 'razorpay';
  createOrder(input: {
    amountPaise: number;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<{ orderId: string; checkoutUrl: string }>;
  /** Verifies the HMAC signature over the exact raw request body. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): GatewayEvent;
  /** Gateway-side list of payments in a time window, for reconciliation. */
  listPayments(from: Date, to: Date): Promise<GatewayPayment[]>;
  /** Gateway-side list of refunds in a time window, for reconciliation. */
  listRefunds(from: Date, to: Date): Promise<GatewayRefund[]>;
}
