export interface GatewayPayment {
  id: string;
  orderId: string;
  amountPaise: number;
  status: 'captured' | 'authorized' | 'failed' | 'refunded';
  method: string | null;
  createdAt: Date;
}

export interface GatewayEvent {
  eventId: string;
  type: string; // payment.captured | payment.authorized | payment.failed | order.paid ...
  payment: GatewayPayment | null;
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
}
