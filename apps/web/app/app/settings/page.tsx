'use client';
import { useEffect, useState } from 'react';
import useSWR from 'swr';
import { useRouter } from 'next/navigation';
import { formatINR, formatRate, GST_STATES } from '@inv/shared';
import { api, fetcher } from '@/lib/api';
import { useMe } from '@/lib/hooks';
import { Button, Card, Field, Input, Select, Skeleton } from '@/components/ui';
import { useToast } from '@/components/toast';

export default function SettingsPage() {
  const { data: me, mutate } = useMe();
  const { data: plan, mutate: mutatePlan } = useSWR<any>('/plan', fetcher);
  const { data: activation } = useSWR<{ events: Array<{ name: string; props: any; createdAt: string }> }>('/activation', fetcher);
  const toast = useToast();
  const router = useRouter();
  const [f, setF] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (me && !f) setF({ ...me.business, gstin: me.business.gstin ?? '', address: me.business.address ?? '', phone: me.business.phone ?? '', upiId: me.business.upiId ?? '' });
  }, [me, f]);

  if (!me || !f) return <Skeleton className="h-96 w-full rounded-xl" />;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api('/business', {
        method: 'PATCH',
        body: {
          name: f.name,
          gstin: f.gstin,
          stateCode: f.stateCode,
          address: f.address,
          phone: f.phone,
          defaultGstRateBp: Number(f.defaultGstRateBp),
          defaultDueDays: Number(f.defaultDueDays),
          invoicePrefix: f.invoicePrefix,
          upiId: f.upiId,
        },
      });
      await mutate();
      toast('Saved', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };
  const switchPlan = async (planCode: 'free' | 'pro') => {
    await api('/plan', { body: { planCode } });
    await Promise.all([mutate(), mutatePlan()]);
    toast(planCode === 'pro' ? 'Upgraded to Pro (demo, no charge)' : 'Switched to Free. All your invoices stay available.', 'success');
  };
  const logout = async () => {
    await api('/auth/logout', { body: {} });
    router.replace('/login');
  };
  const sends = (activation?.events ?? []).filter((e) => e.name === 'invoice_sent' && typeof e.props?.createToSendMs === 'number');
  const median = sends.length ? [...sends.map((s) => s.props.createToSendMs)].sort((a, b) => a - b)[Math.floor(sends.length / 2)] : null;

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>

      <Card className="p-4">
        <h2 className="text-sm font-semibold">Business details</h2>
        <p className="mt-1 text-xs text-zinc-500">Shown on new invoices. Invoices already issued keep the details they were issued with.</p>
        <form onSubmit={save} className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Business name" htmlFor="s-name">
            <Input id="s-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </Field>
          <Field label="GSTIN" htmlFor="s-gstin" hint="Optional for unregistered businesses">
            <Input id="s-gstin" value={f.gstin} autoCapitalize="characters" onChange={(e) => setF({ ...f, gstin: e.target.value })} />
          </Field>
          <Field label="State" htmlFor="s-state">
            <Select id="s-state" value={f.stateCode} onChange={(e) => setF({ ...f, stateCode: e.target.value })}>
              {GST_STATES.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Phone" htmlFor="s-phone">
            <Input id="s-phone" type="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
          </Field>
          <Field label="Address" htmlFor="s-address" className="sm:col-span-2">
            <Input id="s-address" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
          </Field>
          <Field label="Default GST rate" htmlFor="s-rate">
            <Select id="s-rate" value={f.defaultGstRateBp} onChange={(e) => setF({ ...f, defaultGstRateBp: e.target.value })}>
              {[0, 500, 1200, 1800, 2800, 4000].map((r) => (
                <option key={r} value={r}>
                  {formatRate(r)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Payment due after (days)" htmlFor="s-due">
            <Input id="s-due" type="number" min={0} max={365} value={f.defaultDueDays} onChange={(e) => setF({ ...f, defaultDueDays: e.target.value })} />
          </Field>
          <Field label="Invoice prefix" htmlFor="s-prefix" hint="1–3 characters. Numbers look like INV/26-27/000123">
            <Input id="s-prefix" value={f.invoicePrefix} maxLength={3} onChange={(e) => setF({ ...f, invoicePrefix: e.target.value.toUpperCase() })} />
          </Field>
          <Field label="UPI ID" htmlFor="s-upi">
            <Input id="s-upi" value={f.upiId} onChange={(e) => setF({ ...f, upiId: e.target.value })} />
          </Field>
          {error && (
            <p role="alert" className="text-sm text-red-600 sm:col-span-2">
              {error}
            </p>
          )}
          <div className="sm:col-span-2">
            <Button type="submit" loading={saving}>
              Save
            </Button>
          </div>
        </form>
      </Card>

      <Card className="p-4" id="plan">
        <h2 className="text-sm font-semibold">Plan</h2>
        {!plan ? (
          <Skeleton className="mt-3 h-16 w-full" />
        ) : (
          <div className="mt-3 space-y-3 text-sm">
            <p>
              You are on <b className="capitalize">{plan.planCode}</b> ({plan.pricePaise ? `${formatINR(plan.pricePaise)}/month` : 'free'}).{' '}
              {plan.monthlyInvoiceLimit ? `${plan.usedThisMonth} of ${plan.monthlyInvoiceLimit} new invoices used this month.` : 'Unlimited invoices.'}
            </p>
            {plan.upcomingChanges?.map((c: any) => (
              <p key={c.effective_at} className="rounded-lg bg-sky-50 p-3 text-sky-900 ring-1 ring-sky-200">
                Scheduled change from {new Date(c.effective_at).toLocaleDateString('en-IN', { dateStyle: 'medium' })}: {formatINR(c.price_paise)}/month,{' '}
                {c.monthly_invoice_limit ?? 'unlimited'} invoices/month.
              </p>
            ))}
            {plan.planCode === 'free' ? (
              <Button onClick={() => switchPlan('pro')}>Upgrade to Pro (demo)</Button>
            ) : (
              <Button variant="secondary" onClick={() => switchPlan('free')}>
                Switch to Free
              </Button>
            )}
            <p className="text-xs text-zinc-500">
              Limits only apply to creating new invoices. On any plan, including after a downgrade, every invoice you created stays viewable,
              downloadable and exportable.
            </p>
          </div>
        )}
      </Card>

      <Card className="p-4">
        <h2 className="text-sm font-semibold">Your data</h2>
        <p className="mt-1 text-sm text-zinc-500">Download all invoices as CSV. Always available.</p>
        <a href="/api/invoices/export.csv" className="mt-3 inline-flex h-10 items-center rounded-lg bg-white px-4 text-sm font-medium ring-1 ring-inset ring-zinc-300 hover:bg-zinc-50">
          Export CSV
        </a>
      </Card>

      {median !== null && (
        <Card className="p-4">
          <h2 className="text-sm font-semibold">Time to send</h2>
          <p className="mt-1 text-sm text-zinc-600">
            Median time from opening the form to sending: <b className="tabular">{Math.round(median / 1000)}s</b> over {sends.length} invoice
            {sends.length === 1 ? '' : 's'}.
          </p>
        </Card>
      )}

      <div>
        <Button variant="ghost" onClick={logout}>
          Log out
        </Button>
      </div>
    </div>
  );
}
