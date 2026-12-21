import Link from 'next/link';
import { formatINR, type InvoiceDto } from '@inv/shared';
import { StatusBadge } from './ui';

export function InvoiceRow({ inv }: { inv: InvoiceDto }) {
  return (
    <li>
      <Link href={`/app/invoices/${inv.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-zinc-50 focus-visible:bg-zinc-50 focus-visible:outline-none">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-medium text-zinc-900">{inv.customer.name}</span>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-500">
            <span className="tabular">{inv.number}</span>
            <span aria-hidden="true">·</span>
            <span>{new Date(inv.issueDate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
          </div>
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className="tabular font-semibold text-zinc-900">{formatINR(inv.totalPaise)}</span>
          <StatusBadge status={inv.status} overdue={inv.overdue} />
        </div>
      </Link>
    </li>
  );
}
