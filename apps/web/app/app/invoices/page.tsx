'use client';
import useSWRInfinite from 'swr/infinite';
import { useState } from 'react';
import type { InvoiceDto } from '@inv/shared';
import { fetcher } from '@/lib/api';
import { useDebounced } from '@/lib/hooks';
import { Button, ButtonLink, Card, cn, EmptyState, ErrorState, Icon, Input, Skeleton } from '@/components/ui';
import { InvoiceRow } from '@/components/invoice-row';

const filters = [
  { key: '', label: 'All' },
  { key: 'unpaid', label: 'Unpaid' },
  { key: 'overdue', label: 'Overdue' },
  { key: 'paid', label: 'Paid' },
  { key: 'received', label: 'Received (by you)' },
];

type Page = { items: InvoiceDto[]; nextCursor: string | null };

export default function InvoicesPage() {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 250);
  const { data, error, size, setSize, isLoading, isValidating, mutate } = useSWRInfinite<Page>(
    (i, prev) => {
      if (prev && !prev.nextCursor) return null;
      const p = new URLSearchParams({ limit: '20' });
      if (status) p.set('status', status);
      if (dq) p.set('q', dq);
      if (prev?.nextCursor) p.set('before', prev.nextCursor);
      return `/invoices?${p}`;
    },
    fetcher,
  );
  const items = data?.flatMap((p) => p.items) ?? [];
  const hasMore = !!data?.[data.length - 1]?.nextCursor;

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Invoices</h1>
        <a href="/api/invoices/export.csv" className="text-sm font-medium text-brand-600 hover:underline">
          Export CSV
        </a>
      </div>
      <div className="space-y-3">
        <Input type="search" placeholder="Search by customer or invoice number" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search invoices" />
        <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Filter invoices">
          {filters.map((f) => (
            <button
              key={f.key}
              role="tab"
              aria-selected={status === f.key}
              onClick={() => setStatus(f.key)}
              className={cn(
                'h-8 shrink-0 rounded-full px-3 text-sm font-medium ring-1 ring-inset',
                status === f.key ? 'bg-zinc-900 text-white ring-zinc-900' : 'bg-white text-zinc-700 ring-zinc-300 hover:bg-zinc-50',
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <ErrorState message={error.message} onRetry={() => mutate()} />
      ) : (
        <Card>
          {isLoading ? (
            <ul className="divide-y divide-zinc-100" aria-label="Loading invoices">
              {Array.from({ length: 6 }).map((_, i) => (
                <li key={i} className="flex items-center justify-between px-4 py-3">
                  <div className="space-y-2">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-3 w-24" />
                  </div>
                  <Skeleton className="h-5 w-20" />
                </li>
              ))}
            </ul>
          ) : items.length === 0 ? (
            <EmptyState
              title={q || status ? 'No invoices match' : 'No invoices yet'}
              body={q || status ? 'Try a different search or filter.' : 'Your invoices will show up here.'}
              action={!q && !status ? <ButtonLink href="/app/invoices/new"><Icon.plus className="size-4" /> New invoice</ButtonLink> : undefined}
            />
          ) : (
            <ul className="divide-y divide-zinc-100">
              {items.map((inv) => (
                <InvoiceRow key={inv.id} inv={inv} />
              ))}
            </ul>
          )}
        </Card>
      )}
      {hasMore && (
        <div className="flex justify-center">
          <Button variant="secondary" onClick={() => setSize(size + 1)} loading={isValidating}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
