import { config } from '../config';
import type { GatewayPayment, GatewayRefund, PaymentGateway } from './types';
import { parseRazorpayEvent, paymentFromEntity, refundFromEntity, razorpaySignatureHeader, verifyRazorpaySignature } from './razorpay-format';

/**
 * Razorpay adapter SKELETON. Not exercised end to end (no keys available for this build).
 * Webhook verification and parsing are the real scheme and share code with the mock.
 * API calls follow https://razorpay.com/docs/api/ (orders, payments list with from/to/count/skip).
 */
export class RazorpayGateway implements PaymentGateway {
  readonly name = 'razorpay' as const;
  private base = 'https://api.razorpay.com/v1';

  private auth() {
    if (!config.razorpayKeyId || !config.razorpayKeySecret) throw new Error('Razorpay keys not configured');
    return 'Basic ' + Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64');
  }

  async createOrder(input: { amountPaise: number; receipt: string; notes: Record<string, string> }) {
    const res = await fetch(`${this.base}/orders`, {
      method: 'POST',
      headers: { authorization: this.auth(), 'content-type': 'application/json' },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency: 'INR',
        receipt: input.receipt,
        notes: input.notes,
        partial_payment: true,
      }),
    });
    if (!res.ok) throw new Error(`razorpay createOrder ${res.status}`);
    const order = (await res.json()) as { id: string };
    // The public pay page loads Razorpay Checkout.js with this order id (page not built in this case study).
    return { orderId: order.id, checkoutUrl: `${config.publicBaseUrl}/pay/razorpay/${order.id}` };
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return verifyRazorpaySignature(rawBody, razorpaySignatureHeader(headers), config.razorpayWebhookSecret);
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return parseRazorpayEvent(rawBody, headers);
  }

  async listPayments(from: Date, to: Date): Promise<GatewayPayment[]> {
    const out: GatewayPayment[] = [];
    for (let skip = 0; ; skip += 100) {
      const qs = `from=${Math.floor(from.getTime() / 1000)}&to=${Math.ceil(to.getTime() / 1000)}&count=100&skip=${skip}`;
      const res = await fetch(`${this.base}/payments?${qs}`, { headers: { authorization: this.auth() } });
      if (!res.ok) throw new Error(`razorpay listPayments ${res.status}`);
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
      const res = await fetch(`${this.base}/refunds?${qs}`, { headers: { authorization: this.auth() } });
      if (!res.ok) throw new Error(`razorpay listRefunds ${res.status}`);
      const body = (await res.json()) as { items: any[] };
      out.push(...body.items.map(refundFromEntity));
      if (body.items.length < 100) break;
    }
    return out;
  }
}
