import type { Metadata } from 'next';
import { cache } from 'react';
import { notFound } from 'next/navigation';
import { formatINR, formatRate, stateName } from '@inv/shared';
import { PayPanel } from './pay-panel';

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';

// cache(): generateMetadata and the page share one fetch per request.
const load = cache(async function load(token: string) {
  const res = await fetch(`${API}/public/invoices/${encodeURIComponent(token)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Could not load invoice (${res.status})`);
  return res.json();
});

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const data = await load((await params).token).catch(() => null);
  return {
    title: { absolute: data ? `Invoice ${data.invoice.number} from ${data.business.name}` : 'Invoice' },
    robots: { index: false, follow: false },
  };
}

/** Customer-facing invoice. Server-rendered HTML so it opens fast on any phone; the PDF is optional. */
export default async function PublicInvoicePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const data = await load(token);
  if (!data) notFound();
  const { invoice: inv, business: b } = data;
  const fmtDate = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { dateStyle: 'medium' });

  return (
    <main className="mx-auto max-w-2xl px-4 py-6 sm:py-10">
      <div className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-zinc-200">
        <div className="border-b border-zinc-100 p-5 sm:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:justify-between">
            <div>
              <h1 className="text-lg font-semibold">
                {b.name}
                <span className="sr-only"> · invoice {inv.number}</span>
              </h1>
              <div className="text-sm text-zinc-500">{[b.address, stateName(b.stateCode)].filter(Boolean).join(', ')}</div>
              <div className="text-sm text-zinc-500">{b.gstin ? `GSTIN ${b.gstin}` : 'Not registered under GST'}</div>
            </div>
            <div className="sm:text-right">
              <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                {inv.documentType === 'bill_of_supply' ? 'Bill of supply' : 'Tax invoice'}
              </div>
              <div className="tabular font-semibold">{inv.number}</div>
              <div className="text-sm text-zinc-500">{fmtDate(inv.issueDate)}</div>
            </div>
          </div>
        </div>

        {inv.status === 'void' ? (
          <div className="bg-zinc-100 p-5 text-sm text-zinc-800 sm:p-6" role="status">
            <b>This invoice was cancelled</b>
            {data.creditNoteNumber ? <> (credit note <span className="tabular">{data.creditNoteNumber}</span>)</> : null}. Nothing is due.
            Contact {b.name} if you have questions.
          </div>
        ) : (
        <PayPanel
          token={token}
          initial={{ status: inv.status, amountDuePaise: inv.amountDuePaise, amountPaidPaise: inv.amountPaidPaise, pdfStatus: inv.pdfStatus }}
          number={inv.number}
          businessName={b.name}
          totalPaise={inv.totalPaise}
          dueDate={inv.dueDate ? fmtDate(inv.dueDate) : null}
          overdue={inv.overdue}
        />
        )}

        <div className="p-5 text-sm sm:p-6">
          <div className="text-xs font-medium text-zinc-500">Billed to</div>
          <div className="font-medium">{inv.customer.name}</div>
          <div className="text-zinc-500">{[data.customerAddress, stateName(inv.customer.stateCode)].filter(Boolean).join(' · ')}</div>
          {inv.customer.gstin && <div className="text-zinc-500">GSTIN {inv.customer.gstin}</div>}
          <div className="mt-1 text-zinc-500">
            Place of supply: {stateName(inv.customer.stateCode ?? b.stateCode)} ({inv.customer.stateCode ?? b.stateCode})
          </div>
        </div>
        <table className="w-full text-sm">
          <caption className="sr-only">Items</caption>
          <thead className="bg-zinc-50 text-xs text-zinc-500">
            <tr>
              <th scope="col" className="px-5 py-2 text-left font-medium sm:px-6">Item</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Qty</th>
              <th scope="col" className="px-5 py-2 text-right font-medium sm:px-6">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {inv.lines.map((l: any) => (
              <tr key={l.position}>
                <td className="px-5 py-2.5 sm:px-6">
                  {l.description}
                  <div className="text-xs text-zinc-500">
                    {formatINR(l.unitPricePaise)}
                    {inv.documentType === 'tax_invoice' ? ` · GST ${formatRate(l.gstRateBp)}` : ''}
                    {l.hsn ? ` · HSN ${l.hsn}` : ''}
                  </div>
                </td>
                <td className="tabular px-2 py-2.5 text-right">{l.quantity}</td>
                <td className="tabular px-5 py-2.5 text-right sm:px-6">{formatINR(l.totalPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="space-y-1 border-t border-zinc-200 p-5 text-sm sm:p-6">
          {inv.documentType === 'bill_of_supply' ? (
            <div className="text-zinc-600">
              <dt className="sr-only">GST</dt>
              <dd>Bill of Supply: the supplier is not registered under GST, so no GST is charged.</dd>
            </div>
          ) : (
          <>
          <div className="flex justify-between text-zinc-600"><dt>Taxable value</dt><dd className="tabular">{formatINR(inv.subtotalPaise)}</dd></div>
          {inv.supplyType === 'intra' ? (
            <>
              <div className="flex justify-between text-zinc-600"><dt>CGST</dt><dd className="tabular">{formatINR(inv.cgstPaise)}</dd></div>
              <div className="flex justify-between text-zinc-600"><dt>SGST</dt><dd className="tabular">{formatINR(inv.sgstPaise)}</dd></div>
            </>
          ) : (
            <div className="flex justify-between text-zinc-600"><dt>IGST</dt><dd className="tabular">{formatINR(inv.igstPaise)}</dd></div>
          )}
          </>
          )}
          <div className="flex justify-between pt-1 text-base font-semibold"><dt>Total</dt><dd className="tabular">{formatINR(inv.totalPaise)}</dd></div>
        </dl>
        {inv.notes && <p className="border-t border-zinc-100 p-5 text-sm text-zinc-600 sm:p-6">{inv.notes}</p>}
      </div>
      {data.showBranding && <p className="mt-6 text-center text-xs text-zinc-600">Sent with Parchi · free GST invoicing</p>}
    </main>
  );
}
