import { config } from '../config';
import { MockGateway } from './mock';
import { RazorpayGateway } from './razorpay';
import type { PaymentGateway } from './types';

export * from './types';
export * from './razorpay-format';
export { MockGateway, RazorpayGateway };

const gateways = new Map<string, PaymentGateway>();
export function getGateway(name: string = config.paymentGateway): PaymentGateway {
  let g = gateways.get(name);
  if (!g) {
    if (name === 'mock') g = new MockGateway();
    else if (name === 'razorpay') g = new RazorpayGateway();
    else throw new Error(`unknown gateway ${name}`);
    gateways.set(name, g);
  }
  return g;
}
export function setGateway(name: string, g: PaymentGateway) {
  gateways.set(name, g);
}
