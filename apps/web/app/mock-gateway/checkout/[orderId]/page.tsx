'use client';
import { use, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { formatINR, rupeesToPaise } from '@inv/shared';
import { api } from '@/lib/api';
import { Button, Field, Input, Select, Skeleton } from '@/components/ui';

/**
 * MOCK GATEWAY CHECKOUT. Stands in for Razorpay Checkout. No money moves.
 * Paying here records a payment in the mock gateway's own tables and sends signed webhooks to the app.
 */
export default function MockCheckout({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = use(params);
  const search = useSearchParams();
  const returnTo = search.get('return') ?? '/';
  const [order, setOrder] = useState<{ id: string; amountDue: number; receipt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'full' | 'part'>('full');
  const [part, setPart] = useState('');
  const [method, setMethod] = useState('upi');
  const [paying, setPaying] = useState(false);

  useEffect(() => {
    api(`/mock-gateway/v1/orders/${orderId}`).then(setOrder).catch((e) => setError(e.message));
  }, [orderId]);

  const pay = async (fail = false) => {
    if (!order) return;
    const amountPaise = mode === 'part' ? rupeesToPaise(part) : order.amountDue;
    if (!amountPaise || amountPaise <= 0 || amountPaise > order.amountDue) {
      setError('Enter an amount up to the amount due');
      return;
    }
    setPaying(true);
    setError(null);
    try {
      await api(`/mock-gateway/v1/orders/${orderId}/pay`, { body: { amountPaise, method, fail, deliver: { mode: 'async', duplicates: 2, outOfOrder: true } } });
      window.location.href = `${returnTo}?payment=processing`;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Payment failed');
      setPaying(false);
    }
  };

  return (
    <main className="mx-auto max-w-sm px-4 py-8">
      <div className="mb-4 rounded-lg bg-amber-100 px-3 py-2 text-center text-xs font-semibold uppercase tracking-wide text-amber-900 ring-1 ring-amber-300">
        Mock payment gateway · test mode · no real money
      </div>
      <h1 className="sr-only">Mock payment checkout</h1>
      <div className="rounded-2xl bg-white p-6 shadow-sm ring-1 ring-zinc-200">
        <div className="text-sm text-zinc-500">Paying for {order?.receipt ?? '…'}</div>
        {!order && !error ? (
          <Skeleton className="mt-2 h-9 w-40" />
        ) : order ? (
          <div className="tabular mt-1 text-3xl font-semibold">{formatINR(order.amountDue)}</div>
        ) : null}
        {order && order.amountDue > 0 && (
          <div className="mt-6 space-y-4">
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium text-zinc-700">Amount</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="mode" checked={mode === 'full'} onChange={() => setMode('full')} /> Full amount
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="mode" checked={mode === 'part'} onChange={() => setMode('part')} /> Part payment
              </label>
              {mode === 'part' && <Input inputMode="decimal" placeholder="Amount in ₹" value={part} onChange={(e) => setPart(e.target.value)} aria-label="Part payment amount" autoFocus />}
            </fieldset>
            <Field label="Method" htmlFor="method">
              <Select id="method" value={method} onChange={(e) => setMethod(e.target.value)}>
                <option value="upi">UPI</option>
                <option value="card">Card</option>
                <option value="netbanking">Netbanking</option>
              </Select>
            </Field>
            <Button size="lg" className="w-full" onClick={() => pay(false)} loading={paying}>
              Pay (simulate success)
            </Button>
            <button className="w-full text-center text-sm text-zinc-500 underline" onClick={() => pay(true)} disabled={paying}>
              Simulate a failed payment
            </button>
          </div>
        )}
        {order && order.amountDue <= 0 && <p className="mt-4 text-sm text-zinc-600">This order is fully paid.</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
      </div>
      <p className="mt-4 text-center text-xs text-zinc-500">Webhooks are sent twice and out of order on purpose, to show they are only counted once.</p>
    </main>
  );
}
