import { config } from '../config';
import type { GatewayPayment, GatewayRefund, PaymentGateway } from './types';
import { parseRazorpayEvent, paymentFromEntity, refundFromEntity, razorpaySignatureHeader, verifyRazorpaySignature } from './razorpay-format';

/**
 * MOCK PAYMENT GATEWAY ADAPTER (no real money).
 * Talks over HTTP to the mock gateway server mounted at /mock-gateway/v1 (apps/api/src/mock-gateway.ts),
 * which mimics Razorpay's order/payment API and webhook format.
 */
export class MockGateway implements PaymentGateway {
  readonly name = 'mock' as const;
  constructor(
    private apiBase = process.env.MOCK_GATEWAY_API_URL ?? `http://127.0.0.1:${config.apiPort}/mock-gateway/v1`,
    private webhookSecret = config.mockWebhookSecret,
    private keySecret = config.mockKeySecret,
  ) {}

  /** Server-to-server calls authenticate like Razorpay's API (HTTP Basic with key id + secret). */
  private auth() {
    return 'Basic ' + Buffer.from(`rzp_mock:${this.keySecret}`).toString('base64');
  }

  async createOrder(input: { amountPaise: number; receipt: string; notes: Record<string, string> }) {
    const res = await fetch(`${this.apiBase}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: this.auth() },
      body: JSON.stringify({ amount: input.amountPaise, currency: 'INR', receipt: input.receipt, notes: input.notes }),
    });
    if (!res.ok) throw new Error(`mock gateway createOrder failed: ${res.status}`);
    const order = (await res.json()) as { id: string };
    return { orderId: order.id, checkoutUrl: `${config.publicBaseUrl}/mock-gateway/checkout/${order.id}` };
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return verifyRazorpaySignature(rawBody, razorpaySignatureHeader(headers), this.webhookSecret);
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return parseRazorpayEvent(rawBody, headers);
  }

  async listPayments(from: Date, to: Date): Promise<GatewayPayment[]> {
    const out: GatewayPayment[] = [];
    for (let skip = 0; ; skip += 100) {
      const qs = `from=${Math.floor(from.getTime() / 1000)}&to=${Math.ceil(to.getTime() / 1000)}&count=100&skip=${skip}`;
      const res = await fetch(`${this.apiBase}/payments?${qs}`, { headers: { authorization: this.auth() } });
      if (!res.ok) throw new Error(`mock gateway listPayments failed: ${res.status}`);
      const body = (await res.json()) as { items: any[] };
      out.push(...body.items.map(paymentFromEntity));
      if (body.items.length < 100) break;
    }
    return out;
  }

  async listRefunds(from: Date, to: Date): Promise<GatewayRefund[]> {
    const out: GatewayRefund[] = [];
    for (let skip = 0; ; skip += 100) {
      const qs = `from=${Math.floor(from.getTime() / 1000)}&to=${Math.ceil(to.getTime() / 1000)}&count=100&skip=${skip}`;
      const res = await fetch(`${this.apiBase}/refunds?${qs}`, { headers: { authorization: this.auth() } });
      if (!res.ok) throw new Error(`mock gateway listRefunds failed: ${res.status}`);
      const body = (await res.json()) as { items: any[] };
      out.push(...body.items.map(refundFromEntity));
      if (body.items.length < 100) break;
    }
    return out;
  }
}
