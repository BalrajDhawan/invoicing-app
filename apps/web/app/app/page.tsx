'use client';
import useSWR from 'swr';
import Link from 'next/link';
import { formatINR, type InvoiceDto } from '@inv/shared';
import { fetcher } from '@/lib/api';
import { ButtonLink, Card, EmptyState, ErrorState, Icon, Skeleton } from '@/components/ui';
import { InvoiceRow } from '@/components/invoice-row';
import { draftSummary, timeAgo } from '@/lib/drafts';
import { useMe } from '@/lib/hooks';

interface Dashboard {
  invoicesThisMonth: number;
  billedThisMonthPaise: number;
  collectedThisMonthPaise: number;
  outstandingPaise: number;
  toCollectPaise: number;
  toCollectCount: number;
  notSentPaise: number;
  notSentCount: number;
  recordedByOwnerThisMonthPaise: number;
  overdueCount: number;
  overdueAmountPaise: number;
  totalInvoices: number;
  plan: { code: string; monthlyInvoiceLimit: number | null; usedThisMonth: number; pricePaise: number };
  recent: InvoiceDto[];
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'red' | 'green' }) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className={`tabular mt-1 truncate text-lg font-semibold sm:text-xl ${tone === 'red' ? 'text-red-600' : tone === 'green' ? 'text-emerald-700' : 'text-zinc-900'}`}>
        {value}
      </div>
      {sub && <div className="mt-0.5 text-xs text-zinc-500">{sub}</div>}
    </Card>
  );
}

export default function DashboardPage() {
  const { data, error, isLoading, mutate } = useSWR<Dashboard>('/dashboard', fetcher, { refreshInterval: 15000 });
  const { data: plan } = useSWR<any>('/plan', fetcher);
  const { data: me } = useMe();
  const { data: drafts } = useSWR<{ items: Array<{ id: string; data: any; updatedAt: string }> }>('/drafts', fetcher);

  if (error) return <ErrorState message={error.message} onRetry={() => mutate()} />;

  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between">
        <h1 className="text-2xl font-semibold tracking-tight">Home</h1>
        <div className="hidden md:block">
          <ButtonLink href="/app/invoices/new" size="sm">
            <Icon.plus className="size-4" /> New invoice
          </ButtonLink>
        </div>
      </div>

      {plan?.upcomingChanges?.length > 0 && (
        <div className="rounded-xl bg-sky-50 p-4 text-sm text-sky-900 ring-1 ring-sky-200" role="note">
          <b>Plan change notice:</b> from {new Date(plan.upcomingChanges[0].effective_at).toLocaleDateString('en-IN', { dateStyle: 'medium' })}, the{' '}
          {plan.upcomingChanges[0].plan_code} plan will be {formatINR(plan.upcomingChanges[0].price_paise)}/month with{' '}
          {plan.upcomingChanges[0].monthly_invoice_limit ?? 'unlimited'} invoices/month. Nothing changes before that date.
        </div>
      )}

      {drafts && drafts.items.length > 0 && (
        <Card className="flex items-center justify-between gap-3 p-4">
          <div className="min-w-0 text-sm">
            <div className="font-medium">
              {drafts.items.length} unsent draft{drafts.items.length === 1 ? '' : 's'}
            </div>
            <div className="truncate text-xs text-zinc-500">
              Latest: {draftSummary(drafts.items[0].data, !me?.business.gstin).title} · {timeAgo(drafts.items[0].updatedAt)}
            </div>
          </div>
          <ButtonLink href={`/app/invoices/new?draft=${drafts.items[0].id}`} variant="secondary" size="sm">
            Resume
          </ButtonLink>
        </Card>
      )}

      {isLoading || !data ? (
        <div className="grid grid-cols-2 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="p-4">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="mt-2 h-6 w-24" />
            </Card>
          ))}
        </div>
      ) : data.totalInvoices === 0 ? (
        <Card>
          <EmptyState
            icon={<Icon.doc className="size-10" />}
            title="Create your first invoice"
            body="We added a sample customer and two sample items, so your first invoice takes less than a minute."
            action={
              <ButtonLink href="/app/invoices/new" size="lg">
                <Icon.plus className="size-5" /> New invoice
              </ButtonLink>
            }
          />
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Stat
              label="To collect (sent, unpaid)"
              value={formatINR(data.toCollectPaise)}
              sub={`${data.toCollectCount} invoice${data.toCollectCount === 1 ? '' : 's'}`}
            />
            <Stat
              label="Not sent yet"
              value={formatINR(data.notSentPaise)}
              sub={data.notSentCount ? `${data.notSentCount} created, not shared` : 'Nothing waiting'}
            />
            <Stat
              label="Overdue"
              value={formatINR(data.overdueAmountPaise)}
              sub={`${data.overdueCount} invoice${data.overdueCount === 1 ? '' : 's'}`}
              tone={data.overdueCount ? 'red' : undefined}
            />
            <Stat label="Paid online this month" value={formatINR(data.collectedThisMonthPaise)} sub="Gateway-confirmed" tone="green" />
            <Stat label="Recorded by you this month" value={formatINR(data.recordedByOwnerThisMonthPaise)} sub="Cash, UPI, bank" />
            <Stat label="Billed this month" value={formatINR(data.billedThisMonthPaise)} sub={`${data.invoicesThisMonth} invoice${data.invoicesThisMonth === 1 ? '' : 's'}`} />
          </div>

          {data.plan.monthlyInvoiceLimit !== null && (
            <Card className="p-4">
              <div className="flex items-center justify-between text-sm">
                <span className="font-medium">Free plan</span>
                <span className="tabular text-zinc-600">
                  {data.plan.usedThisMonth} of {data.plan.monthlyInvoiceLimit} invoices this month
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-label="Free invoices used this month" aria-valuemin={0} aria-valuemax={data.plan.monthlyInvoiceLimit} aria-valuenow={data.plan.usedThisMonth}>
                <div
                  className={`h-full rounded-full ${data.plan.usedThisMonth >= data.plan.monthlyInvoiceLimit ? 'bg-red-500' : 'bg-brand-600'}`}
                  style={{ width: `${Math.min(100, (data.plan.usedThisMonth / data.plan.monthlyInvoiceLimit) * 100)}%` }}
                />
              </div>
              <p className="mt-2 text-xs text-zinc-500">
                The limit applies to new invoices only. Existing invoices are always viewable, downloadable and exportable.{' '}
                <Link href="/app/settings#plan" className="font-medium text-brand-600 hover:underline">
                  Upgrade to Pro
                </Link>
              </p>
            </Card>
          )}

          <Card>
            <div className="flex items-center justify-between px-4 pt-4">
              <h2 className="text-sm font-semibold">Recent invoices</h2>
              <Link href="/app/invoices" className="text-sm font-medium text-brand-600 hover:underline">
                View all
              </Link>
            </div>
            <ul className="mt-2 divide-y divide-zinc-100">
              {data.recent.map((inv) => (
                <InvoiceRow key={inv.id} inv={inv} />
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
