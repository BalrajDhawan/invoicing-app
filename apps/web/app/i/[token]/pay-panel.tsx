'use client';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { formatINR } from '@inv/shared';
import { api } from '@/lib/api';
import { Button, Icon, Spinner } from '@/components/ui';
import { PdfDownloadButton } from '@/components/pdf-download';

interface Status {
  status: string;
  amountDuePaise: number;
  amountPaidPaise: number;
  pdfStatus: string;
}

export function PayPanel({
  token,
  initial,
  totalPaise,
  dueDate,
  overdue,
  number,
  businessName,
}: {
  token: string;
  initial: Status;
  totalPaise: number;
  dueDate: string | null;
  overdue: boolean;
  number: string;
  businessName: string;
}) {
  const search = useSearchParams();
  const returning = search.get('payment') === 'processing';
  const [s, setS] = useState<Status>(initial);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(returning && initial.status !== 'paid');
  const [slow, setSlow] = useState(false);

  // After returning from checkout, poll until the gateway confirms (webhook). We never assume success.
  useEffect(() => {
    if (!waiting) return; // the PDF button polls on its own; this only waits for a payment confirmation
    let n = 0;
    let t: ReturnType<typeof setTimeout>;
    const tick = async () => {
      n++;
      try {
        const next = await api<Status>(`/public/invoices/${token}/status`);
        setS(next);
        if (next.amountPaidPaise !== initial.amountPaidPaise || next.status === 'paid') {
          setWaiting(false);
          setSlow(false);
          return;
        }

      } catch {}
      // Never offer "Pay" again while a payment may still be confirming: keep polling, just less often.
      if (n > 40) setSlow(true);
      t = setTimeout(tick, n > 40 ? 5000 : 1500);
    };
    t = setTimeout(tick, 1500);
    return () => clearTimeout(t);
  }, [waiting, token, initial.amountPaidPaise, s.pdfStatus]);

  const pay = async () => {
    setPaying(true);
    setError(null);
    try {
      const r = await api<{ checkoutUrl: string }>(`/public/invoices/${token}/checkout`, { body: {} });
      const url = new URL(r.checkoutUrl, window.location.origin);
      url.searchParams.set('return', `/i/${token}`);
      window.location.href = url.pathname + url.search;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start payment');
      setPaying(false);
    }
  };

  const paid = s.status === 'paid';
  const received = s.status === 'received';
  return (
    <div className={`p-5 sm:p-6 ${paid ? 'bg-emerald-50' : 'bg-zinc-50'}`}>
      {paid ? (
        <div className="flex items-center gap-3" role="status">
          <span className="flex size-10 items-center justify-center rounded-full bg-emerald-600 text-white">
            <Icon.check className="size-6" />
          </span>
          <div>
            <div className="font-semibold text-emerald-900">Paid</div>
            <div className="tabular text-sm text-emerald-800">{formatINR(totalPaise)} received. Thank you!</div>
          </div>
        </div>
      ) : received ? (
        <div className="flex items-center gap-3" role="status">
          <span className="flex size-10 items-center justify-center rounded-full bg-violet-600 text-white">
            <Icon.check className="size-6" />
          </span>
          <div>
            <div className="font-semibold text-violet-950">Payment received</div>
            <div className="text-sm text-violet-900">{businessName} recorded this payment (cash, UPI or bank transfer). Nothing is due.</div>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-baseline justify-between">
            <span className="text-sm text-zinc-600">{s.amountPaidPaise > 0 ? 'Balance due' : 'Amount due'}</span>
            <span className="tabular text-3xl font-semibold">{formatINR(s.amountDuePaise)}</span>
          </div>
          {dueDate && <p className={`mt-1 text-right text-sm ${overdue ? 'font-medium text-red-600' : 'text-zinc-500'}`}>{overdue ? 'Overdue since' : 'Due by'} {dueDate}</p>}
          {s.amountPaidPaise > 0 && <p className="tabular mt-1 text-right text-sm text-zinc-500">{formatINR(s.amountPaidPaise)} already paid</p>}
          {waiting ? (
            <div className="mt-4 flex items-center gap-2 rounded-lg bg-white p-3 text-sm text-zinc-700 ring-1 ring-zinc-200" role="status" aria-live="polite">
              <Spinner className="size-4" />
              {slow
                ? "Still confirming with the bank. Please don't pay again: this page updates by itself once it's confirmed, and payments are re-checked automatically every few minutes."
                : 'Confirming your payment with the bank…'}
            </div>
          ) : (
            <Button size="lg" className="mt-4 w-full" onClick={pay} loading={paying}>
              Pay {formatINR(s.amountDuePaise)}
            </Button>
          )}
          {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
        </>
      )}
      <div className="mt-4 text-center text-sm">
        <PdfDownloadButton url={`/api/public/invoices/${token}/pdf`} filename={`${number.replace(/\//g, '-')}.pdf`} />
      </div>
    </div>
  );
}
