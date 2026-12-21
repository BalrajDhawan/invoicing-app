'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { computeInvoice, formatINR, formatRate, GST_STATES, rupeesToPaise, stateName } from '@inv/shared';
import { api, ApiError, fetcher } from '@/lib/api';
import { useDebounced, useMe } from '@/lib/hooks';
import type { Customer, Item } from '@/lib/types';
import { Combobox } from '@/components/combobox';
import { Button, Card, cn, Field, Icon, Input, Select, Skeleton } from '@/components/ui';
import { useToast } from '@/components/toast';

const RATE_OPTIONS = [0, 500, 1200, 1800, 2800, 4000, 300, 25];

interface LineState {
  key: string;
  itemId: string | null;
  description: string;
  hsn: string | null;
  quantity: string;
  price: string; // rupees, as typed
  gstRateBp: number;
}

interface DraftData {
  customer: Customer | null;
  lines: LineState[];
  notes: string;
  issueDate: string;
  dueDate: string;
}

const uid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()).slice(2));
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => {
  const x = new Date(d + 'T00:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const paiseToRupeesInput = (p: number) => (p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2));
const emptyLine = (rate: number): LineState => ({ key: uid(), itemId: null, description: '', hsn: null, quantity: '1', price: '', gstRateBp: rate });

export function CreateInvoiceForm() {
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();
  const { data: me } = useMe();
  const welcome = params.get('welcome') === '1';

  // Timing for the "create and send in under 60 seconds" goal: starts when the form opens.
  const startedAt = useRef<number>(Date.now());
  const [draftId] = useState<string>(() => params.get('draft') ?? uid());
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [lines, setLines] = useState<LineState[]>([]);
  const [notes, setNotes] = useState('');
  const [issueDate, setIssueDate] = useState(today());
  const [dueDate, setDueDate] = useState('');
  const [showMore, setShowMore] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<{ message: string; code?: string } | null>(null);
  const [submitting, setSubmitting] = useState<false | 'creating' | 'sending'>(false);
  const [draftState, setDraftState] = useState<'idle' | 'saving' | 'saved' | 'offline'>('idle');
  const [loaded, setLoaded] = useState(false);
  const idemKey = useRef<string | null>(null);

  const defaultRate = me?.business.defaultGstRateBp ?? 1800;

  // ---- initial state: resume a draft, or welcome prefill, or one empty line ----
  useEffect(() => {
    if (!me || loaded) return;
    (async () => {
      const resume = params.get('draft');
      if (resume) {
        try {
          const d = await api<{ data: DraftData }>(`/drafts/${resume}`);
          setCustomer(d.data.customer);
          setLines(d.data.lines?.length ? d.data.lines : [emptyLine(defaultRate)]);
          setNotes(d.data.notes ?? '');
          if (d.data.issueDate) setIssueDate(d.data.issueDate);
          if (d.data.dueDate) setDueDate(d.data.dueDate);
          setLoaded(true);
          return;
        } catch {
          /* fall through to a fresh form */
        }
      }
      setDueDate(addDays(today(), me.business.defaultDueDays));
      if (welcome) {
        try {
          const [c, i] = await Promise.all([api<{ items: Customer[] }>('/customers?limit=1'), api<{ items: Item[] }>('/items?limit=1')]);
          if (c.items[0]) setCustomer(c.items[0]);
          const it = i.items[0];
          setLines([
            it
              ? { key: uid(), itemId: it.id, description: it.name, hsn: it.hsn, quantity: '1', price: paiseToRupeesInput(it.unitPricePaise), gstRateBp: it.gstRateBp }
              : emptyLine(defaultRate),
          ]);
        } catch {
          setLines([emptyLine(defaultRate)]);
        }
      } else {
        setLines([emptyLine(defaultRate)]);
      }
      setLoaded(true);
    })();
  }, [me, loaded, params, welcome, defaultRate]);

  // ---- derived: payload + live totals (same tax code as the server) ----
  const parsedLines = useMemo(
    () =>
      lines.map((l) => ({
        itemId: l.itemId,
        description: l.description.trim(),
        hsn: l.hsn,
        quantity: Number(l.quantity),
        unitPricePaise: rupeesToPaise(l.price) ?? NaN,
        gstRateBp: l.gstRateBp,
      })),
    [lines],
  );
  const totals = useMemo(() => {
    if (!me) return null;
    const valid = parsedLines.filter((l) => l.quantity > 0 && Number.isFinite(l.unitPricePaise));
    try {
      return computeInvoice(valid.length ? valid : [], me.business.stateCode, customer?.stateCode ?? null);
    } catch {
      return null;
    }
  }, [parsedLines, me, customer]);

  const payload = useMemo(
    () => ({
      customerId: customer?.id,
      issueDate,
      dueDate: dueDate || null,
      notes: notes.trim() || null,
      lines: parsedLines,
    }),
    [customer, issueDate, dueDate, notes, parsedLines],
  );
  const payloadJson = JSON.stringify(payload);
  // A new body needs a new idempotency key; retries of the same body reuse it.
  useEffect(() => {
    idemKey.current = null;
  }, [payloadJson]);

  // ---- autosave draft (debounced) ----
  const draftData: DraftData = useMemo(() => ({ customer, lines, notes, issueDate, dueDate }), [customer, lines, notes, issueDate, dueDate]);
  const debouncedDraft = useDebounced(draftData, 800);
  const touched = useRef(false);
  useEffect(() => {
    if (!loaded) return;
    if (!touched.current) {
      touched.current = true;
      return;
    }
    const meaningful = debouncedDraft.customer || debouncedDraft.lines.some((l) => l.description || l.price);
    if (!meaningful || submitting) return;
    setDraftState('saving');
    try {
      localStorage.setItem(`draft:${draftId}`, JSON.stringify(debouncedDraft));
    } catch {}
    api(`/drafts/${draftId}`, { method: 'PUT', body: { data: debouncedDraft } })
      .then(() => setDraftState('saved'))
      .catch(() => setDraftState('offline'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedDraft]);

  const updateLine = (key: string, patch: Partial<LineState>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  function validate() {
    const e: Record<string, string> = {};
    if (!customer) e.customer = 'Pick or add a customer';
    lines.forEach((l, i) => {
      if (!l.description.trim()) e[`line${i}.description`] = 'Item name is required';
      if (!(Number(l.quantity) > 0)) e[`line${i}.quantity`] = 'Qty > 0';
      if (rupeesToPaise(l.price) === null) e[`line${i}.price`] = 'Enter a price';
    });
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  async function submit() {
    setSubmitError(null);
    if (!validate()) {
      const first = document.querySelector('[aria-invalid="true"]') as HTMLElement | null;
      first?.focus();
      return;
    }
    if (!idemKey.current) idemKey.current = uid();
    setSubmitting('creating');
    let invoiceId: string | null = null;
    try {
      const inv = await api<{ id: string }>('/invoices', {
        body: { ...payload, startedAt: startedAt.current, draftId },
        headers: { 'idempotency-key': idemKey.current },
      });
      invoiceId = inv.id;
      setSubmitting('sending');
      const sent = await api<{ createToSendMs: number | null }>(`/invoices/${inv.id}/send`, {
        body: { channels: ['link', 'whatsapp'], startedAt: startedAt.current },
      });
      try {
        localStorage.removeItem(`draft:${draftId}`);
      } catch {}
      const secs = sent.createToSendMs !== null ? Math.round(sent.createToSendMs / 1000) : null;
      router.push(`/app/invoices/${inv.id}?sent=1${secs !== null ? `&t=${secs}` : ''}`);
    } catch (err) {
      setSubmitting(false);
      if (invoiceId) {
        // Created but "send" failed (e.g. network): the invoice exists; let the user share from its page.
        toast('Invoice created. Open it to share.', 'info');
        router.push(`/app/invoices/${invoiceId}`);
        return;
      }
      if (err instanceof ApiError) setSubmitError({ message: err.message, code: err.code });
      else setSubmitError({ message: 'Something went wrong. Your draft is saved; try again.' });
    }
  }

  if (!me || !loaded) {
    return (
      <div className="space-y-4" aria-busy="true" aria-label="Loading form">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  const interState = !!customer?.stateCode && customer.stateCode !== me.business.stateCode;

  return (
    <div className="pb-36 md:pb-0">
      <div className="mb-4 flex items-center gap-3">
        <Link href="/app" className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 md:hidden" aria-label="Back">
          <Icon.back />
        </Link>
        <h1 className="flex-1 text-2xl font-semibold tracking-tight">New invoice</h1>
        <DraftIndicator state={draftState} />
      </div>

      {welcome && (
        <div className="mb-4 rounded-xl bg-brand-50 p-4 text-sm text-brand-900 ring-1 ring-brand-100">
          <b>Welcome!</b> We filled in a sample customer and item so you can see how it works. Change anything, then tap{' '}
          <b>Create &amp; send</b>.
        </div>
      )}

      <div className="space-y-4">
        <Card className="p-4">
          <CustomerSection
            customer={customer}
            onChange={(c) => {
              setCustomer(c);
              setErrors((e) => ({ ...e, customer: '' }));
            }}
            businessState={me.business.stateCode}
            error={errors.customer}
          />
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Items</h2>
            {customer && (
              <span className="text-xs text-zinc-500">
                {interState ? `IGST · supply to ${stateName(customer.stateCode)}` : 'CGST + SGST · same state'}
              </span>
            )}
          </div>
          <ol className="space-y-4">
            {lines.map((l, i) => (
              <LineRow
                key={l.key}
                index={i}
                line={l}
                errors={errors}
                canRemove={lines.length > 1}
                onChange={(patch) => updateLine(l.key, patch)}
                onRemove={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
              />
            ))}
          </ol>
          <Button variant="ghost" size="sm" className="mt-3 text-brand-700" onClick={() => setLines((ls) => [...ls, emptyLine(defaultRate)])}>
            <Icon.plus className="size-4" /> Add item
          </Button>
        </Card>

        <Card className="p-4">
          <button
            type="button"
            className="flex w-full items-center justify-between text-sm font-medium text-zinc-700"
            aria-expanded={showMore}
            onClick={() => setShowMore((s) => !s)}
          >
            <span>Dates and notes</span>
            <span className="text-xs text-zinc-500">
              {showMore ? 'Hide' : `Due ${dueDate ? new Date(dueDate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—'}`}
            </span>
          </button>
          {showMore && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Invoice date" htmlFor="issueDate">
                <Input id="issueDate" type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />
              </Field>
              <Field label="Due date" htmlFor="dueDate">
                <Input id="dueDate" type="date" value={dueDate} min={issueDate} onChange={(e) => setDueDate(e.target.value)} />
              </Field>
              <Field label="Notes (shown on invoice)" htmlFor="notes" className="sm:col-span-2">
                <Input id="notes" value={notes} maxLength={1000} placeholder="e.g. Thank you! UPI: you@upi" onChange={(e) => setNotes(e.target.value)} />
              </Field>
            </div>
          )}
        </Card>

        {totals && <TotalsCard totals={totals} />}

        {submitError && (
          <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-800 ring-1 ring-red-200">
            <p>{submitError.message}</p>
            {submitError.code === 'plan_limit_reached' && (
              <p className="mt-2">
                <Link href="/app/settings#plan" className="font-medium underline">
                  Upgrade to Pro
                </Link>{' '}
                for unlimited invoices. Your draft is saved.
              </p>
            )}
          </div>
        )}

        {/* Desktop action */}
        <div className="hidden justify-end md:flex">
          <Button size="lg" onClick={submit} loading={!!submitting}>
            {submitting === 'creating' ? 'Creating…' : submitting === 'sending' ? 'Preparing link…' : 'Create & send'}
          </Button>
        </div>
      </div>

      {/* Mobile sticky action bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white px-4 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-3 md:hidden">
        <div className="mb-2 flex items-baseline justify-between">
          <span className="text-sm text-zinc-500">Total</span>
          <span className="tabular text-lg font-semibold">{formatINR(totals?.totalPaise ?? 0)}</span>
        </div>
        <Button size="lg" className="w-full" onClick={submit} loading={!!submitting}>
          {submitting === 'creating' ? 'Creating…' : submitting === 'sending' ? 'Preparing link…' : 'Create & send'}
        </Button>
      </div>
    </div>
  );
}

function DraftIndicator({ state }: { state: 'idle' | 'saving' | 'saved' | 'offline' }) {
  if (state === 'idle') return null;
  return (
    <span className="text-xs text-zinc-500" aria-live="polite">
      {state === 'saving' ? 'Saving draft…' : state === 'saved' ? 'Draft saved' : 'Saved on this device'}
    </span>
  );
}

function TotalsCard({ totals }: { totals: ReturnType<typeof computeInvoice> }) {
  return (
    <Card className="p-4">
      <dl className="space-y-1.5 text-sm">
        <div className="flex justify-between text-zinc-600">
          <dt>Taxable value</dt>
          <dd className="tabular">{formatINR(totals.subtotalPaise)}</dd>
        </div>
        {totals.supplyType === 'intra' ? (
          <>
            <div className="flex justify-between text-zinc-600">
              <dt>CGST</dt>
              <dd className="tabular">{formatINR(totals.cgstPaise)}</dd>
            </div>
            <div className="flex justify-between text-zinc-600">
              <dt>SGST</dt>
              <dd className="tabular">{formatINR(totals.sgstPaise)}</dd>
            </div>
          </>
        ) : (
          <div className="flex justify-between text-zinc-600">
            <dt>IGST</dt>
            <dd className="tabular">{formatINR(totals.igstPaise)}</dd>
          </div>
        )}
        <div className="flex justify-between border-t border-zinc-200 pt-2 text-base font-semibold">
          <dt>Total</dt>
          <dd className="tabular">{formatINR(totals.totalPaise)}</dd>
        </div>
      </dl>
    </Card>
  );
}

function CustomerSection({
  customer,
  onChange,
  businessState,
  error,
}: {
  customer: Customer | null;
  onChange: (c: Customer | null) => void;
  businessState: string;
  error?: string;
}) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 150);
  const { data, isLoading } = useSWR<{ items: Customer[] }>(customer ? null : `/customers?q=${encodeURIComponent(dq)}`, fetcher, {
    keepPreviousData: true,
  });
  const [creating, setCreating] = useState<string | null>(null);

  if (customer) {
    return (
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-zinc-500">Bill to</div>
          <div className="truncate font-medium">{customer.name}</div>
          <div className="text-xs text-zinc-500">
            {[customer.phone, stateName(customer.stateCode), customer.gstin].filter(Boolean).join(' · ') || 'No contact details'}
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={() => onChange(null)}>
          Change
        </Button>
      </div>
    );
  }
  if (creating !== null) {
    return <NewCustomerForm initialName={creating} businessState={businessState} onCancel={() => setCreating(null)} onCreated={(c) => onChange(c)} />;
  }
  return (
    <Field label="Bill to" htmlFor="customer" error={error}>
      <Combobox<Customer>
        inputId="customer"
        label="Customer"
        placeholder="Search or add a customer"
        value={q}
        onQuery={setQ}
        options={data?.items ?? []}
        loading={isLoading}
        onSelect={(c) => onChange(c)}
        onCreate={(name) => setCreating(name)}
        createLabel={(n) => `Add new customer “${n}”`}
        invalid={!!error}
        renderOption={(c) => (
          <div>
            <div className="font-medium">{c.name}</div>
            <div className="text-xs text-zinc-500">{[c.phone, stateName(c.stateCode)].filter(Boolean).join(' · ')}</div>
          </div>
        )}
      />
    </Field>
  );
}

function NewCustomerForm({
  initialName,
  businessState,
  onCancel,
  onCreated,
}: {
  initialName: string;
  businessState: string;
  onCancel: () => void;
  onCreated: (c: Customer) => void;
}) {
  const [f, setF] = useState({ name: initialName, phone: '', stateCode: businessState, gstin: '', email: '' });
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const c = await api<Customer>('/customers', {
        body: { name: f.name, phone: f.phone || null, stateCode: f.stateCode, gstin: f.gstin || null, email: f.email || null },
      });
      onCreated(c);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
      setSaving(false);
    }
  };
  return (
    <div className="space-y-3">
      <div className="text-sm font-semibold">New customer</div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" htmlFor="nc-name">
          <Input id="nc-name" value={f.name} autoFocus onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="WhatsApp number" htmlFor="nc-phone" hint="To send the invoice on WhatsApp">
          <Input id="nc-phone" type="tel" inputMode="tel" autoComplete="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        </Field>
        <Field label="State" htmlFor="nc-state">
          <Select id="nc-state" value={f.stateCode} onChange={(e) => setF({ ...f, stateCode: e.target.value })}>
            {GST_STATES.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="GSTIN (optional)" htmlFor="nc-gstin">
          <Input id="nc-gstin" value={f.gstin} autoCapitalize="characters" onChange={(e) => setF({ ...f, gstin: e.target.value })} />
        </Field>
        <Field label="Email (optional)" htmlFor="nc-email" className="sm:col-span-2">
          <Input id="nc-email" type="email" inputMode="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        </Field>
      </div>
      {err && (
        <p role="alert" className="text-sm text-red-600">
          {err}
        </p>
      )}
      <div className="flex gap-2">
        <Button onClick={save} loading={saving} disabled={!f.name.trim()}>
          Save customer
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function LineRow({
  index,
  line,
  errors,
  canRemove,
  onChange,
  onRemove,
}: {
  index: number;
  line: LineState;
  errors: Record<string, string>;
  canRemove: boolean;
  onChange: (p: Partial<LineState>) => void;
  onRemove: () => void;
}) {
  const dq = useDebounced(line.description, 150);
  const [focused, setFocused] = useState(false);
  const { data, isLoading } = useSWR<{ items: Item[] }>(focused ? `/items?q=${encodeURIComponent(line.itemId ? '' : dq)}` : null, fetcher, {
    keepPreviousData: true,
  });
  const qty = Number(line.quantity);
  const price = rupeesToPaise(line.price);
  const lineTotal = qty > 0 && price !== null ? Math.round(qty * price) : null;
  const e = (k: string) => errors[`line${index}.${k}`];
  const pickItem = useCallback(
    (it: Item) => onChange({ itemId: it.id, description: it.name, hsn: it.hsn, price: paiseToRupeesInput(it.unitPricePaise), gstRateBp: it.gstRateBp }),
    [onChange],
  );

  return (
    <li className="rounded-lg bg-zinc-50 p-3 ring-1 ring-zinc-200" onFocus={() => setFocused(true)}>
      <div className="flex items-start gap-2">
        <div className="flex-1">
          <label htmlFor={`item-${line.key}`} className="sr-only">
            Item {index + 1}
          </label>
          <Combobox<Item>
            inputId={`item-${line.key}`}
            label={`Item ${index + 1}`}
            placeholder="Item or service"
            value={line.description}
            onQuery={(v) => onChange({ description: v, itemId: null })}
            options={(data?.items ?? []).filter((it) => it.name !== line.description)}
            loading={focused && isLoading}
            onSelect={pickItem}
            invalid={!!e('description')}
            renderOption={(it) => (
              <div className="flex justify-between gap-3">
                <span className="truncate">{it.name}</span>
                <span className="tabular shrink-0 text-zinc-500">
                  {formatINR(it.unitPricePaise)} · {formatRate(it.gstRateBp)}
                </span>
              </div>
            )}
          />
          {e('description') && <p className="mt-1 text-xs text-red-600">{e('description')}</p>}
        </div>
        {canRemove && (
          <button type="button" onClick={onRemove} className="mt-1.5 rounded-md p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700" aria-label={`Remove item ${index + 1}`}>
            <Icon.trash className="size-4" />
          </button>
        )}
      </div>
      <div className="mt-2 grid grid-cols-[4.5rem_1fr_5.5rem] gap-2">
        <div>
          <label htmlFor={`qty-${line.key}`} className="mb-0.5 block text-xs text-zinc-500">
            Qty
          </label>
          <Input id={`qty-${line.key}`} inputMode="decimal" value={line.quantity} invalid={!!e('quantity')} onChange={(ev) => onChange({ quantity: ev.target.value })} className="tabular" />
        </div>
        <div>
          <label htmlFor={`price-${line.key}`} className="mb-0.5 block text-xs text-zinc-500">
            Price (₹, before tax)
          </label>
          <Input
            id={`price-${line.key}`}
            inputMode="decimal"
            placeholder="0"
            value={line.price}
            invalid={!!e('price')}
            onChange={(ev) => onChange({ price: ev.target.value })}
            className="tabular"
          />
        </div>
        <div>
          <label htmlFor={`gst-${line.key}`} className="mb-0.5 block text-xs text-zinc-500">
            GST
          </label>
          <Select id={`gst-${line.key}`} value={line.gstRateBp} onChange={(ev) => onChange({ gstRateBp: Number(ev.target.value) })}>
            {RATE_OPTIONS.map((r) => (
              <option key={r} value={r}>
                {formatRate(r)}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div className={cn('mt-2 text-right text-xs text-zinc-500', lineTotal === null && 'invisible')}>
        <span className="tabular">{lineTotal !== null ? `${formatINR(lineTotal)} + ${formatRate(line.gstRateBp)} GST` : '-'}</span>
      </div>
    </li>
  );
}
