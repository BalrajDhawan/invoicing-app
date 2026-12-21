'use client';
import { use, useEffect, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { useSearchParams } from 'next/navigation';
import { formatINR, formatRate, rupeesToPaise, stateName, type InvoiceDto } from '@inv/shared';
import { api, ApiError, fetcher } from '@/lib/api';
import { useMe } from '@/lib/hooks';
import { Button, ButtonLink, Card, ErrorState, Field, Icon, Input, StatusBadge } from '@/components/ui';
import { PdfDownloadButton } from '@/components/pdf-download';
import { PageSkeleton } from '@/components/skeletons';
import { useToast } from '@/components/toast';

type Detail = InvoiceDto & {
  creditNote: { number: string; reason: string; createdAt: string } | null;
  customerContact: { email: string | null; phone: string | null };
  ownerReceipts: Array<{ id: string; amountPaise: number; method: 'cash' | 'upi' | 'bank'; receivedOn: string; note: string | null; recordedAt: string }>;
  payments: Array<{
    id: string;
    amountPaise: number;
    method: string | null;
    source: string;
    capturedAt: string;
    gatewayPaymentId: string;
    overpaid: boolean;
    status: 'captured' | 'mismatch';
    mismatchReason: string | null;
    refundedPaise: number;
  }>;
};

export default function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const search = useSearchParams();
  const justCreated = search.get('created') === '1';
  const { data: me } = useMe();
  const toast = useToast();
  const { data: inv, error, mutate } = useSWR<Detail>(`/invoices/${id}`, fetcher, {
    // Poll quickly while the PDF is being prepared; slowly while money is still due; not at all once settled.
    refreshInterval: (d) => (!d ? 0 : d.pdfStatus === 'pending' ? 1500 : ['paid', 'received', 'void'].includes(d.status) ? 0 : 10000),
  });
  useEffect(() => {
    if (inv) document.title = `${inv.number} · Parchi`;
  }, [inv]);
  const [sent, setSent] = useState<{ createToSendMs: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);

  if (error) {
    const missing = error instanceof ApiError && error.status === 404;
    return <ErrorState message={missing ? 'Invoice not found.' : error.message} onRetry={missing ? undefined : () => mutate()} />;
  }
  if (!inv) return <PageSkeleton label="Loading invoice" kind="invoice" />;

  const cancelled = inv.status === 'void';
  const email = inv.customerContact?.email ?? inv.customer.email;
  /** "Sent" is recorded when the owner actually shares: tapping WhatsApp, copying the link or emailing. */
  const markSent = async (channels: string[]) => {
    try {
      const r = await api<{ createToSendMs: number | null; firstSend: boolean }>(`/invoices/${id}/send`, { body: { channels } });
      if (r.firstSend) setSent({ createToSendMs: r.createToSendMs });
      mutate();
      return r;
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not record the send', 'error');
      return null;
    }
  };
  const copyLink = async () => {
    await navigator.clipboard?.writeText(inv.publicUrl).catch(() => {});
    toast('Link copied', 'success');
    await markSent(['link']);
  };
  const sendEmail = async () => {
    setBusy(true);
    const r = await markSent(['email']);
    setBusy(false);
    if (r) toast(`Email queued to ${email}`, 'success');
  };
  const waText = `Hi ${inv.customer.name}, here is invoice ${inv.number} from ${me?.business.name ?? ''} for ${formatINR(inv.totalPaise)}. View and pay: ${inv.publicUrl}`;
  const digits = (inv.customer.phone ?? '').replace(/\D/g, '');
  const waUrl = `https://wa.me/${digits.length === 10 ? '91' + digits : digits}?text=${encodeURIComponent(waText)}`;
  const sentSecs = sent?.createToSendMs != null ? Math.round(sent.createToSendMs / 1000) : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Link href="/app/invoices" className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100" aria-label="Back to invoices">
          <Icon.back />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="tabular truncate text-xl font-semibold tracking-tight">{inv.number}</h1>
          <p className="text-sm text-zinc-500">{inv.customer.name}</p>
        </div>
        <StatusBadge status={inv.status} overdue={inv.overdue} />
      </div>

      {cancelled ? (
        <div className="rounded-xl bg-zinc-100 p-4 text-sm text-zinc-800 ring-1 ring-zinc-200" role="status">
          <b>Cancelled</b>
          {inv.creditNote && (
            <>
              {' '}
              with credit note <span className="tabular font-medium">{inv.creditNote.number}</span> ({inv.creditNote.reason}).
            </>
          )}{' '}
          The invoice stays in your records and its number is not reused.
        </div>
      ) : sent ? (
        <div className="rounded-xl bg-emerald-50 p-4 ring-1 ring-emerald-200" role="status">
          <div className="flex items-center gap-2 font-medium text-emerald-900">
            <Icon.check className="size-5 text-emerald-600" />
            Sent{sentSecs !== null ? ` · ${sentSecs}s from opening the form` : ''}
          </div>
        </div>
      ) : justCreated && inv.status === 'issued' ? (
        <div className="rounded-xl bg-brand-50 p-4 ring-1 ring-brand-100" role="status">
          <div className="flex items-center gap-2 font-medium text-brand-900">
            <Icon.check className="size-5 text-brand-600" />
            Invoice {inv.number} created. Now send it.
          </div>
          <p className="mt-1 text-sm text-brand-800">Tap WhatsApp to send it to {inv.customer.name}. They can view it and pay from the link.</p>
        </div>
      ) : null}

      <Card className="p-4">
        <div className="flex items-baseline justify-between">
          <span className="text-sm text-zinc-500">
            {inv.status === 'paid' ? 'Paid (gateway-confirmed)' : inv.status === 'received' ? 'Received (recorded by you)' : cancelled ? 'Total (cancelled)' : 'Amount due'}
          </span>
          <span className="tabular text-2xl font-semibold">
            {formatINR(inv.status === 'paid' || inv.status === 'received' || cancelled ? inv.totalPaise : inv.amountDuePaise)}
          </span>
        </div>
        {(inv.amountPaidPaise > 0 || inv.amountReceivedByOwnerPaise > 0) && inv.status !== 'paid' && inv.status !== 'received' && (
          <p className="mt-1 text-right text-sm text-zinc-500">
            {formatINR(inv.amountPaidPaise + inv.amountReceivedByOwnerPaise)} of {formatINR(inv.totalPaise)} received
          </p>
        )}
        {!cancelled && (
          <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <ButtonLink href={waUrl} variant="whatsapp" size="lg" onClick={() => void markSent(['whatsapp'])}>
              <Icon.whatsapp /> WhatsApp
            </ButtonLink>
            <Button variant="secondary" size="lg" onClick={copyLink}>
              <Icon.link /> Copy link
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={sendEmail}
              loading={busy}
              disabled={!email}
              aria-describedby={email ? undefined : 'email-hint'}
            >
              <Icon.mail /> Email
            </Button>
          </div>
        )}
        {!cancelled && !email && <AddEmailHint customerId={inv.customer.id} onSaved={() => mutate()} />}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 text-sm">
          <PdfDownloadButton
            url={`/api/invoices/${inv.id}/pdf`}
            filename={`${inv.number.replace(/\//g, '-')}.pdf`}
            retryUrl={`/api/invoices/${inv.id}/pdf/retry`}
          />
          <a href={inv.publicUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-600 hover:underline">
            Customer view ↗
          </a>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="grid gap-4 p-4 text-sm sm:grid-cols-2">
          <div>
            <div className="text-xs font-medium text-zinc-500">Bill to</div>
            <div className="font-medium">{inv.customer.name}</div>
            <div className="text-zinc-500">{[inv.customer.phone, stateName(inv.customer.stateCode), inv.customer.gstin].filter(Boolean).join(' · ')}</div>
          </div>
          <div className="sm:text-right">
            <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              {inv.documentType === 'bill_of_supply' ? 'Bill of supply' : 'Tax invoice'}
            </div>
            <div className="text-zinc-500">
              Place of supply: {stateName(inv.customer.stateCode ?? me?.business.stateCode)} ({inv.customer.stateCode ?? me?.business.stateCode})
            </div>
            <div className="text-zinc-500">Issued {new Date(inv.issueDate + 'T00:00:00').toLocaleDateString('en-IN', { dateStyle: 'medium' })}</div>
            {inv.dueDate && <div className={inv.overdue ? 'font-medium text-red-600' : 'text-zinc-500'}>Due {new Date(inv.dueDate + 'T00:00:00').toLocaleDateString('en-IN', { dateStyle: 'medium' })}</div>}
          </div>
        </div>
        <table className="w-full text-sm">
          <caption className="sr-only">Line items</caption>
          <thead className="bg-zinc-50 text-xs text-zinc-500">
            <tr>
              <th scope="col" className="px-4 py-2 text-left font-medium">Item</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Qty</th>
              <th scope="col" className="hidden px-2 py-2 text-right font-medium sm:table-cell">Rate</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {inv.lines?.map((l) => (
              <tr key={l.position}>
                <td className="px-4 py-2">
                  <div>{l.description}</div>
                  <div className="text-xs text-zinc-500">
                    {[inv.documentType === 'tax_invoice' ? `GST ${formatRate(l.gstRateBp)}` : null, l.hsn ? `HSN ${l.hsn}` : null].filter(Boolean).join(' · ')}
                  </div>
                </td>
                <td className="tabular px-2 py-2 text-right">{l.quantity}</td>
                <td className="tabular hidden px-2 py-2 text-right sm:table-cell">{formatINR(l.unitPricePaise)}</td>
                <td className="tabular px-4 py-2 text-right">{formatINR(l.totalPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="space-y-1 border-t border-zinc-200 p-4 text-sm">
          {inv.documentType === 'tax_invoice' ? (
            <>
              <Row label="Taxable value" value={inv.subtotalPaise} />
              {inv.supplyType === 'intra' ? (
                <>
                  <Row label="CGST" value={inv.cgstPaise} />
                  <Row label="SGST" value={inv.sgstPaise} />
                </>
              ) : (
                <Row label="IGST" value={inv.igstPaise} />
              )}
            </>
          ) : (
            <div className="text-zinc-600">
              <dt className="sr-only">GST</dt>
              <dd>Bill of Supply: no GST charged.</dd>
            </div>
          )}
          <div className="flex justify-between pt-1 text-base font-semibold">
            <dt>Total</dt>
            <dd className="tabular">{formatINR(inv.totalPaise)}</dd>
          </div>
        </dl>
      </Card>

      <Card className="p-4">
        <h2 className="text-sm font-semibold">Paid online (gateway-confirmed)</h2>
        {inv.payments.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-500">
            No online payments yet. The invoice shows &ldquo;Paid&rdquo; only after the payment gateway confirms the payment.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-zinc-100 text-sm">
            {inv.payments.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 py-2">
                <div>
                  <div className="tabular font-medium">{formatINR(p.amountPaise)}</div>
                  <div className="text-xs text-zinc-500">
                    {new Date(p.capturedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })} · {p.method ?? 'online'} · confirmed via{' '}
                    {p.source === 'webhook' ? 'gateway webhook' : 'reconciliation'}
                    {p.refundedPaise > 0 && ` · ${formatINR(p.refundedPaise)} refunded`}
                  </div>
                </div>
                {p.status === 'mismatch' ? (
                  <span className="text-xs font-medium text-red-700" title={p.mismatchReason ?? undefined}>
                    Not applied: {p.mismatchReason}
                  </span>
                ) : p.overpaid ? (
                  <span className="text-xs font-medium text-amber-700">Overpaid</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="p-4">
        <h2 className="text-sm font-semibold">Received outside the gateway (recorded by you)</h2>
        {inv.ownerReceipts.length > 0 ? (
          <ul className="mt-2 divide-y divide-zinc-100 text-sm">
            {inv.ownerReceipts.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                <div>
                  <div className="tabular font-medium">{formatINR(r.amountPaise)}</div>
                  <div className="text-xs text-zinc-500">
                    {METHOD_LABEL[r.method]} · received {new Date(r.receivedOn + 'T00:00:00').toLocaleDateString('en-IN', { dateStyle: 'medium' })}
                    {r.note ? ` · ${r.note}` : ''}
                  </div>
                </div>
                <span className="rounded-full bg-violet-50 px-2 py-0.5 text-xs font-medium text-violet-800 ring-1 ring-violet-200">Recorded by you</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-zinc-500">Got cash, a UPI transfer to your own account, or a bank transfer? Record it here.</p>
        )}
        {!cancelled && inv.amountDuePaise > 0 && <OwnerReceiptForm invoiceId={id} duePaise={inv.amountDuePaise} onSaved={() => mutate()} />}
      </Card>

      {!cancelled && inv.amountPaidPaise === 0 && inv.amountReceivedByOwnerPaise === 0 && (
        <Card className="p-4">
          {!cancelOpen ? (
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="text-zinc-600">Made a mistake? Invoices can&rsquo;t be edited or deleted once issued.</span>
              <Button variant="ghost" size="sm" className="text-red-700" onClick={() => setCancelOpen(true)}>
                Cancel invoice
              </Button>
            </div>
          ) : (
            <CancelForm
              invoiceId={id}
              onDone={(n) => {
                setCancelOpen(false);
                toast(`Cancelled with credit note ${n}`, 'success');
                mutate();
              }}
              onClose={() => setCancelOpen(false)}
            />
          )}
        </Card>
      )}
    </div>
  );
}

function CancelForm({ invoiceId, onDone, onClose }: { invoiceId: string; onDone: (cn: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setErr(null);
        try {
          const r = await api<{ creditNoteNumber: string }>(`/invoices/${invoiceId}/cancel`, { body: { reason } });
          onDone(r.creditNoteNumber);
        } catch (x) {
          setErr(x instanceof Error ? x.message : 'Could not cancel');
          setSaving(false);
        }
      }}
    >
      <p className="text-sm text-zinc-700">
        Cancelling issues a credit note for the full amount. The invoice stays in your records and its number is not reused.
      </p>
      <Field label="Reason" htmlFor="cancel-reason" error={err}>
        <Input id="cancel-reason" value={reason} autoFocus required minLength={3} placeholder="e.g. Wrong customer" onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="danger" loading={saving} disabled={reason.trim().length < 3}>
          Cancel invoice
        </Button>
        <Button type="button" variant="ghost" onClick={onClose}>
          Keep it
        </Button>
      </div>
    </form>
  );
}

function Row({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between text-zinc-600">
      <dt>{label}</dt>
      <dd className="tabular">{formatINR(value)}</dd>
    </div>
  );
}

const METHOD_LABEL = { cash: 'Cash', upi: 'UPI (to your account)', bank: 'Bank transfer' } as const;

/** Record money received outside the gateway. Shown as "Received (recorded by owner)", never as "Paid". */
function OwnerReceiptForm({ invoiceId, duePaise, onSaved }: { invoiceId: string; duePaise: number; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState((duePaise / 100).toFixed(2));
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank'>('cash');
  const [date, setDate] = useState(new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10));
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  if (!open) {
    return (
      <Button variant="secondary" size="sm" className="mt-3" onClick={() => setOpen(true)}>
        Record a cash / UPI / bank payment
      </Button>
    );
  }
  const amountPaise = rupeesToPaise(amount);
  return (
    <form
      className="mt-3 space-y-3 rounded-lg bg-zinc-50 p-3 ring-1 ring-zinc-200"
      onSubmit={async (e) => {
        e.preventDefault();
        if (amountPaise === null || amountPaise <= 0) return setErr('Enter the amount you received, e.g. 450 or 99.50');
        if (amountPaise > duePaise) return setErr(`That is more than the ${formatINR(duePaise)} still due.`);
        setSaving(true);
        setErr(null);
        try {
          await api(`/invoices/${invoiceId}/receipts`, { body: { amountPaise, method, receivedOn: date, note: note.trim() || null } });
          toast('Recorded. It shows as "Received (recorded by you)", separate from online payments.', 'success');
          setOpen(false);
          onSaved();
        } catch (x) {
          setErr(x instanceof Error ? x.message : 'Could not save');
        } finally {
          setSaving(false);
        }
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Amount received ₹" htmlFor="rc-amount">
          <Input id="rc-amount" inputMode="decimal" value={amount} invalid={!!err} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <fieldset>
          <legend className="mb-1 block text-sm font-medium text-zinc-700">How</legend>
          <div className="flex flex-wrap gap-3 pt-2 text-sm">
            {(['cash', 'upi', 'bank'] as const).map((m) => (
              <label key={m} className="flex items-center gap-1.5">
                <input type="radio" name="rc-method" checked={method === m} onChange={() => setMethod(m)} /> {m === 'upi' ? 'UPI' : m === 'bank' ? 'Bank' : 'Cash'}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Date received" htmlFor="rc-date">
          <Input id="rc-date" type="date" value={date} max={new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
      <Field label="Note (optional)" htmlFor="rc-note">
        <Input id="rc-note" value={note} maxLength={300} placeholder="e.g. Paid at the counter" onChange={(e) => setNote(e.target.value)} />
      </Field>
      {err && (
        <p role="alert" className="text-sm text-red-600">
          {err}
        </p>
      )}
      <p className="text-xs text-zinc-500">
        This is recorded by you, not confirmed by a payment gateway. The invoice will show &ldquo;Received (recorded by you)&rdquo;, never &ldquo;Paid&rdquo;.
      </p>
      <div className="flex gap-2">
        <Button type="submit" loading={saving}>
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The Email button is disabled without an address; say why and let the owner add one right here. */
function AddEmailHint({ customerId, onSaved }: { customerId: string; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  return (
    <div id="email-hint" className="mt-2 text-sm text-zinc-600">
      {!open ? (
        <p>
          Add the customer&rsquo;s email to send by email.{' '}
          <button type="button" className="font-medium text-brand-700 underline" onClick={() => setOpen(true)}>
            Add email
          </button>
        </p>
      ) : (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            setErr(null);
            try {
              await api(`/customers/${customerId}`, { method: 'PATCH', body: { email: value } });
              setOpen(false);
              onSaved();
            } catch (x) {
              setErr(x instanceof Error ? x.message : 'Could not save');
            } finally {
              setSaving(false);
            }
          }}
        >
          <Field label="Customer email" htmlFor="cust-email" error={err} className="min-w-56 flex-1">
            <Input id="cust-email" type="email" inputMode="email" autoFocus value={value} invalid={!!err} onChange={(e) => setValue(e.target.value)} />
          </Field>
          <Button type="submit" loading={saving} disabled={!value.trim()}>
            Save email
          </Button>
        </form>
      )}
    </div>
  );
}
