'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { computeInvoice, documentTypeFor, formatINR, formatRate, GST_STATES, rupeesToPaise, stateName } from '@inv/shared';
import {
  draftSummary,
  LARGE_INVOICE_PAISE,
  LARGE_LINE_PAISE,
  lineAmountError,
  priceError,
  quantityError,
  timeAgo,
  type DraftData,
  type LineState,
} from '@/lib/drafts';
import { GstRateSelect } from '@/components/gst-rate-select';
import { api, ApiError, fetcher } from '@/lib/api';
import { useDebounced, useMe } from '@/lib/hooks';
import type { Customer, Item } from '@/lib/types';
import { Combobox } from '@/components/combobox';
import { Button, Card, cn, Field, Icon, Input, Select, Skeleton } from '@/components/ui';


const uid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()).slice(2));
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => {
  const x = new Date(d + 'T00:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const paiseToRupeesInput = (p: number) => (p % 100 === 0 ? String(p / 100) : (p / 100).toFixed(2));

// Local copy of each draft, used when the server can't be reached. Pruned after 7 days.
const LOCAL_PREFIX = 'draft:';
const LOCAL_TTL_MS = 7 * 86_400_000;
type LocalDraft = { savedAt: number; data: DraftData };
function readLocalDraft(id: string): LocalDraft | null {
  try {
    const v = JSON.parse(localStorage.getItem(LOCAL_PREFIX + id) ?? 'null');
    return v && v.savedAt && v.data ? v : null;
  } catch {
    return null;
  }
}
function localDrafts(): Array<{ id: string } & LocalDraft> {
  const out: Array<{ id: string } & LocalDraft> = [];
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k?.startsWith(LOCAL_PREFIX)) continue;
      const d = readLocalDraft(k.slice(LOCAL_PREFIX.length));
      if (!d || Date.now() - d.savedAt > LOCAL_TTL_MS) localStorage.removeItem(k);
      else out.push({ id: k.slice(LOCAL_PREFIX.length), ...d });
    }
  } catch {}
  return out;
}
const emptyLine = (rate: number): LineState => ({ key: uid(), itemId: null, description: '', hsn: null, quantity: '1', price: '', gstRateBp: rate });

export function CreateInvoiceForm() {
  const router = useRouter();
  const params = useSearchParams();
  const { data: me } = useMe();
  const welcome = params.get('welcome') === '1';

  // Timing for the "create and send in under 60 seconds" goal: a monotonic clock from when the form opens,
  // so the device's wall clock (often wrong on phones) cannot distort it.
  const openedAt = useRef<number>(typeof performance !== 'undefined' ? performance.now() : 0);
  const [draftId, setDraftId] = useState<string>(() => params.get('draft') ?? uid());
  const [resumable, setResumable] = useState<Array<{ id: string; data: DraftData; updatedAt: string | number }>>([]);
  const [focusErrors, setFocusErrors] = useState(0);
  // Name typed into "+ Add new customer" while that inline form is open and not yet saved (null = closed).
  const [newCustomerName, setNewCustomerName] = useState<string | null>(null);
  // After the first blocked submit, errors are re-checked as the user edits, so fixed problems disappear.
  const [attempted, setAttempted] = useState(false);
  const errorSummaryRef = useRef<HTMLDivElement>(null);
  const submitErrorRef = useRef<HTMLDivElement>(null);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [lines, setLines] = useState<LineState[]>([]);
  const [notes, setNotes] = useState('');
  const [issueDate, setIssueDate] = useState(today());
  const [dueDate, setDueDate] = useState('');
  const [showMore, setShowMore] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<{ message: string; code?: string } | null>(null);
  const [submitting, setSubmitting] = useState<false | 'creating'>(false);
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
        let data: DraftData | null = null;
        try {
          data = (await api<{ data: DraftData }>(`/drafts/${resume}`)).data;
        } catch {
          data = readLocalDraft(resume)?.data ?? null; // offline or not yet synced: use this device's copy
        }
        if (data) {
          applyDraft(data);
          setLoaded(true);
          return;
        }
      }
      setDueDate(addDays(today(), me.business.defaultDueDays));
      // Offer to resume recent unsent drafts (server list, or this device's copies when offline).
      api<{ items: Array<{ id: string; data: DraftData; updatedAt: string }> }>('/drafts')
        .then((r) => setResumable(r.items.filter((d) => d.id !== draftId)))
        .catch(() => setResumable(localDrafts().filter((d) => d.id !== draftId).map((d) => ({ id: d.id, data: d.data, updatedAt: d.savedAt }))));
      if (welcome) {
        try {
          // No sample customer: the first invoice must go to a real customer (it gets a real GST number).
          const i = await api<{ items: Item[] }>('/items?limit=1');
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, loaded, params, welcome, defaultRate]);

  function applyDraft(data: DraftData) {
    setCustomer(data.customer);
    setLines(data.lines?.length ? data.lines : [emptyLine(defaultRate)]);
    setNotes(data.notes ?? '');
    if (data.issueDate) setIssueDate(data.issueDate);
    if (data.dueDate) setDueDate(data.dueDate);
  }

  function resumeDraft(d: { id: string; data: DraftData }) {
    setDraftId(d.id);
    applyDraft(d.data);
    setResumable([]);
    window.history.replaceState(null, '', `/app/invoices/new?draft=${d.id}`);
  }

  async function discardDraft(id: string) {
    setResumable((r) => r.filter((x) => x.id !== id));
    try {
      localStorage.removeItem(LOCAL_PREFIX + id);
    } catch {}
    await api(`/drafts/${id}`, { method: 'DELETE' }).catch(() => {});
  }

  // Move focus to the first invalid field after React has rendered the error state.
  // Runs after React has rendered the error state. Target, in document order: the first invalid field, or an
  // element that asked for focus (e.g. "Save customer"); if neither exists, the error summary. Never a silent no-op.
  useEffect(() => {
    if (!focusErrors) return;
    const target =
      (document.querySelector('[aria-invalid="true"], [data-focus-on-error="true"]') as HTMLElement | null) ?? errorSummaryRef.current;
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
  }, [focusErrors]);

  // A server-side refusal (plan limit, date rules...) is announced and focused too.
  useEffect(() => {
    if (!submitError) return;
    submitErrorRef.current?.scrollIntoView({ block: 'center' });
    submitErrorRef.current?.focus({ preventScroll: true });
  }, [submitError]);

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
  const docType = documentTypeFor(me?.business.gstin);
  const billOfSupply = docType === 'bill_of_supply';
  // Only lines with a valid quantity and price are totalled; the totals card says how many are left out.
  const lineOk = lines.map((l) => !quantityError(l.quantity) && !priceError(l.price) && !lineAmountError(l.quantity, l.price));
  const lineOkKey = lineOk.join(',');
  const skippedLines = lines.filter((l, i) => !lineOk[i] && (l.description.trim() || l.price.trim())).length;
  const totals = useMemo(() => {
    if (!me) return null;
    const ok = lineOkKey.split(',');
    const valid = parsedLines.filter((_, i) => ok[i] === 'true');
    try {
      return computeInvoice(valid, me.business.stateCode, customer?.stateCode ?? null, docType);
    } catch {
      return null;
    }
  }, [parsedLines, me, customer, docType, lineOkKey]);
  const [confirmLarge, setConfirmLarge] = useState<string | null>(null);
  const largeConfirmed = useRef(false);
  const confirmRef = useRef<HTMLDivElement>(null);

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
    largeConfirmed.current = false;
    setConfirmLarge(null);
  }, [payloadJson]);

  // ---- autosave draft (debounced) ----
  const draftData: DraftData = useMemo(() => ({ customer, lines, notes, issueDate, dueDate }), [customer, lines, notes, issueDate, dueDate]);
  const debouncedDraft = useDebounced(draftData, 800);
  // Save only when the form differs from how it was loaded (not "skip the first change", which lost fast edits).
  const initialJson = useRef<string | null>(null);
  useEffect(() => {
    if (loaded && initialJson.current === null) initialJson.current = JSON.stringify(draftData);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);
  useEffect(() => {
    if (!loaded || initialJson.current === null) return;
    if (JSON.stringify(debouncedDraft) === initialJson.current) return;
    const meaningful = debouncedDraft.customer || debouncedDraft.lines.some((l) => l.description || l.price);
    if (!meaningful || submitting) return;
    setDraftState('saving');
    try {
      localStorage.setItem(LOCAL_PREFIX + draftId, JSON.stringify({ savedAt: Date.now(), data: debouncedDraft }));
    } catch {}
    // Keep the draft id in the URL so a refresh or a shared tab resumes the same draft.
    if (!new URLSearchParams(window.location.search).get('draft')) {
      window.history.replaceState(null, '', `/app/invoices/new?draft=${draftId}`);
    }
    api(`/drafts/${draftId}`, { method: 'PUT', body: { data: debouncedDraft } })
      .then(() => setDraftState('saved'))
      .catch(() => setDraftState('offline'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedDraft]);

  const updateLine = (key: string, patch: Partial<LineState>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  function computeErrors(): Record<string, string> {
    const e: Record<string, string> = {};
    if (!customer) {
      e.customer = newCustomerName !== null ? 'Save this customer first to create the invoice' : 'Pick or add a customer';
    }
    lines.forEach((l, i) => {
      if (!l.description.trim()) e[`line${i}.description`] = 'Item name is required';
      const q = quantityError(l.quantity);
      if (q) e[`line${i}.quantity`] = q;
      const p = priceError(l.price) ?? lineAmountError(l.quantity, l.price);
      if (p) e[`line${i}.price`] = p;
    });
    if (dueDate && dueDate < issueDate) e.dueDate = 'Due date cannot be before the invoice date';
    return e;
  }

  function validate() {
    const e = computeErrors();
    if (e.dueDate) setShowMore(true);
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  // After a blocked submit: drop errors the user has fixed (never add new ones until the next submit).
  useEffect(() => {
    if (!attempted) return;
    const now = computeErrors();
    setErrors((prev) => {
      const next: Record<string, string> = {};
      for (const k of Object.keys(prev)) if (prev[k] && now[k]) next[k] = now[k];
      return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempted, customer, lines, issueDate, dueDate, newCustomerName]);

  async function submit() {
    setSubmitError(null);
    setAttempted(true);
    if (!validate()) {
      setFocusErrors((n) => n + 1);
      return;
    }
    // Unusually large amounts need an explicit "yes" (typo protection: 4500000 instead of 4500).
    if (!largeConfirmed.current && totals) {
      const bigLine = totals.lines.find((l) => l.totalPaise >= LARGE_LINE_PAISE);
      if (bigLine || totals.totalPaise >= LARGE_INVOICE_PAISE) {
        setConfirmLarge(
          bigLine
            ? `${formatINR(bigLine.totalPaise)} for "${bigLine.description}" is unusually large for one line.`
            : `${formatINR(totals.totalPaise)} is unusually large for one invoice.`,
        );
        setTimeout(() => {
          confirmRef.current?.scrollIntoView({ block: 'center' });
          confirmRef.current?.focus({ preventScroll: true });
        }, 0);
        return;
      }
    }
    setConfirmLarge(null);
    if (!idemKey.current) idemKey.current = uid();
    setSubmitting('creating');
    const formElapsedMs = Math.max(0, Math.round(performance.now() - openedAt.current));
    try {
      const inv = await api<{ id: string }>('/invoices', {
        body: { ...payload, formElapsedMs, draftId },
        headers: { 'idempotency-key': idemKey.current },
      });
      try {
        localStorage.removeItem(LOCAL_PREFIX + draftId);
      } catch {}
      // Not "sent" yet: the invoice is marked sent only when the owner actually shares it (next screen).
      router.push(`/app/invoices/${inv.id}?created=1`);
    } catch (err) {
      setSubmitting(false);
      if (err instanceof ApiError && err.details && err.code === 'validation_failed') {
        setSubmitError({ message: err.message, code: err.code });
      } else if (err instanceof ApiError) setSubmitError({ message: err.message, code: err.code });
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
          <b>Welcome!</b> Type the name of a customer you are billing today (you can add them right here). We filled in a sample
          item you can change. Then tap <b>Create invoice</b> and share it on WhatsApp.
        </div>
      )}

      {resumable.length > 0 && (
        <Card className="mb-4 p-4">
          <h2 className="text-sm font-semibold">Unsent drafts</h2>
          <ul className="mt-2 divide-y divide-zinc-100">
            {resumable.slice(0, 3).map((d) => {
              const sum = draftSummary(d.data, billOfSupply);
              return (
                <li key={d.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{sum.title}</div>
                    <div className="text-xs text-zinc-500">
                      {sum.items} item{sum.items === 1 ? '' : 's'} · <span className="tabular">{formatINR(sum.total)}</span> · {timeAgo(d.updatedAt)}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button size="sm" variant="secondary" onClick={() => resumeDraft(d)}>
                      Resume
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => discardDraft(d.id)} aria-label={`Discard draft: ${sum.title}`}>
                      Discard
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <div className="space-y-4">
        <Card className="p-4">
          <CustomerSection
            customer={customer}
            onChange={(c) => {
              setCustomer(c);
              setNewCustomerName(null);
              setErrors((e) => ({ ...e, customer: '' }));
            }}
            creating={newCustomerName}
            onCreatingChange={(name) => {
              setNewCustomerName(name);
              // Cancelling (or opening) the inline form clears its "save first" alert.
              setErrors((e) => ({ ...e, customer: '' }));
            }}
            businessState={me.business.stateCode}
            error={errors.customer}
            autoFocus={welcome}
          />
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">
              Items{!billOfSupply && <span className="font-normal text-zinc-500"> · prices exclude GST</span>}
            </h2>
            {customer && !billOfSupply && (
              <span className="text-xs text-zinc-500">
                {interState ? `IGST · supply to ${stateName(customer.stateCode)}` : 'CGST + SGST · same state'}
              </span>
            )}
          </div>
          {billOfSupply && (
            <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200" role="note">
              You haven&rsquo;t added a GSTIN, so this is a Bill of Supply without GST.{' '}
              <Link href="/app/settings" className="font-medium underline">
                Add GSTIN in Settings
              </Link>{' '}
              to charge GST.
            </p>
          )}
          <ol className="space-y-4">
            {lines.map((l, i) => (
              <LineRow
                key={l.key}
                index={i}
                line={l}
                errors={errors}
                canRemove={lines.length > 1}
                billOfSupply={billOfSupply}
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
                <Input id="issueDate" type="date" value={issueDate} max={today()} onChange={(e) => setIssueDate(e.target.value)} />
              </Field>
              <Field label="Due date" htmlFor="dueDate" error={errors.dueDate}>
                <Input id="dueDate" type="date" value={dueDate} min={issueDate} invalid={!!errors.dueDate} onChange={(e) => setDueDate(e.target.value)} />
              </Field>
              <Field label="Notes (shown on invoice)" htmlFor="notes" className="sm:col-span-2">
                <Input id="notes" value={notes} maxLength={1000} placeholder="e.g. Thank you! UPI: you@upi" onChange={(e) => setNotes(e.target.value)} />
              </Field>
            </div>
          )}
        </Card>

        {totals && <TotalsCard totals={totals} skippedLines={skippedLines} />}

        {confirmLarge && (
          <div
            ref={confirmRef}
            tabIndex={-1}
            role="alertdialog"
            aria-labelledby="large-title"
            aria-describedby="large-desc"
            className="rounded-xl bg-amber-50 p-4 text-sm text-amber-950 ring-1 ring-amber-300 focus:outline-2 focus:outline-amber-500"
          >
            <p id="large-title" className="font-semibold">
              Are you sure?
            </p>
            <p id="large-desc" className="mt-1">
              {confirmLarge} Please check the quantity and price before creating the invoice.
            </p>
            <div className="mt-3 flex gap-2">
              <Button
                size="sm"
                onClick={() => {
                  largeConfirmed.current = true;
                  setConfirmLarge(null);
                  void submit();
                }}
              >
                Yes, create it
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setConfirmLarge(null)}>
                Go back and check
              </Button>
            </div>
          </div>
        )}

        {Object.values(errors).some(Boolean) && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            role="alert"
            className="rounded-xl bg-red-50 p-4 text-sm text-red-800 ring-1 ring-red-200 focus:outline-2 focus:outline-red-400"
          >
            <p className="font-medium">The invoice isn&rsquo;t created yet. Fix this first:</p>
            <ul className="mt-1 list-disc pl-5">
              {[...new Set(Object.values(errors).filter(Boolean))].map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </div>
        )}

        {submitError && (
          <div
            ref={submitErrorRef}
            tabIndex={-1}
            role="alert"
            className="rounded-xl bg-red-50 p-4 text-sm text-red-800 ring-1 ring-red-200 focus:outline-2 focus:outline-red-400"
          >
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
            {submitting ? 'Creating…' : 'Create invoice'}
          </Button>
        </div>
      </div>

      {/* Mobile sticky action bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white px-4 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-3 md:hidden">
        <div className="mb-2 flex items-baseline justify-between">
          <span className="text-sm text-zinc-500">
            Total
            {skippedLines > 0 && (
              <span className="ml-1 text-red-700">
                · {skippedLines} item{skippedLines === 1 ? '' : 's'} to fix
              </span>
            )}
          </span>
          <span className="tabular text-lg font-semibold">{formatINR(totals?.totalPaise ?? 0)}</span>
        </div>
        <Button size="lg" className="w-full" onClick={submit} loading={!!submitting}>
          {submitting ? 'Creating…' : 'Create invoice'}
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

function TotalsCard({ totals, skippedLines }: { totals: ReturnType<typeof computeInvoice>; skippedLines: number }) {
  const bos = totals.documentType === 'bill_of_supply';
  return (
    <Card className="p-4">
      {skippedLines > 0 && (
        <p className="mb-2 text-sm text-red-700" role="status">
          {skippedLines} item{skippedLines === 1 ? ' has' : 's have'} a quantity or price to fix and {skippedLines === 1 ? "isn't" : "aren't"} counted below.
        </p>
      )}
      <dl className="space-y-1.5 text-sm">
        {bos ? (
          <div className="flex justify-between text-zinc-600">
            <dt>Bill of Supply</dt>
            <dd>No GST charged</dd>
          </div>
        ) : (
          <>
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
          </>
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
  creating,
  onCreatingChange,
  businessState,
  error,
  autoFocus,
}: {
  customer: Customer | null;
  onChange: (c: Customer | null) => void;
  /** Name for the open "+ Add new customer" form; null when it is closed. Owned by the parent form for validation. */
  creating: string | null;
  onCreatingChange: (name: string | null) => void;
  businessState: string;
  error?: string;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 150);
  const { data, isLoading } = useSWR<{ items: Customer[] }>(customer ? null : `/customers?q=${encodeURIComponent(dq)}`, fetcher, {
    keepPreviousData: true,
  });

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
    return (
      <NewCustomerForm
        initialName={creating}
        businessState={businessState}
        blockedError={error || null}
        onCancel={() => onCreatingChange(null)}
        onCreated={(c) => onChange(c)}
      />
    );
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
        onCreate={(name) => onCreatingChange(name)}
        createLabel={(n) => `Add new customer “${n}”`}
        invalid={!!error}
        autoFocus={autoFocus}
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
  blockedError,
  onCancel,
  onCreated,
}: {
  initialName: string;
  businessState: string;
  /** Set when "Create invoice" was pressed while this form is still unsaved. */
  blockedError: string | null;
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
        <Field label="Name" htmlFor="nc-name" error={blockedError && !f.name.trim() ? "Enter the customer's name" : null}>
          <Input
            id="nc-name"
            value={f.name}
            autoFocus
            invalid={!!blockedError && !f.name.trim()}
            onChange={(e) => setF({ ...f, name: e.target.value })}
          />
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
      {blockedError && (
        <p id="nc-blocked" role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200">
          {blockedError}
        </p>
      )}
      {err && (
        <p role="alert" className="text-sm text-red-600">
          {err}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          onClick={save}
          loading={saving}
          disabled={!f.name.trim()}
          aria-describedby={blockedError ? 'nc-blocked' : undefined}
          data-focus-on-error={blockedError && f.name.trim() ? 'true' : undefined}
        >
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
  billOfSupply,
  onChange,
  onRemove,
}: {
  index: number;
  line: LineState;
  errors: Record<string, string>;
  canRemove: boolean;
  billOfSupply: boolean;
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
  // Errors shown while typing (once the field has a value) and on submit.
  const liveQty = line.quantity.trim() ? quantityError(line.quantity) : null;
  const livePrice = line.price.trim() ? (priceError(line.price) ?? lineAmountError(line.quantity, line.price)) : null;
  const lineTotal = !liveQty && !livePrice && price !== null && qty > 0 ? Math.round(qty * price) : null;
  const e = (k: string) => (k === 'quantity' ? liveQty : k === 'price' ? livePrice : null) ?? errors[`line${index}.${k}`];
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
      <div className={cn('mt-2 grid items-start gap-2', billOfSupply ? 'grid-cols-[4.5rem_1fr]' : 'grid-cols-[4.5rem_1fr_5.5rem]')}>
        <div>
          <label htmlFor={`qty-${line.key}`} className="mb-0.5 block h-4 text-xs text-zinc-500">
            Qty
          </label>
          <Input
            id={`qty-${line.key}`}
            inputMode="decimal"
            value={line.quantity}
            invalid={!!e('quantity')}
            aria-describedby={e('quantity') ? `qty-err-${line.key}` : undefined}
            onChange={(ev) => onChange({ quantity: ev.target.value })}
            className="tabular"
          />
          {e('quantity') && (
            <p id={`qty-err-${line.key}`} className="mt-1 text-xs text-red-600">
              {e('quantity')}
            </p>
          )}
        </div>
        <div>
          <label htmlFor={`price-${line.key}`} className="mb-0.5 block h-4 whitespace-nowrap text-xs text-zinc-500">
            Price ₹{!billOfSupply && <span className="sr-only"> (excl. GST)</span>}
          </label>
          <Input
            id={`price-${line.key}`}
            inputMode="decimal"
            placeholder="0"
            value={line.price}
            invalid={!!e('price')}
            aria-describedby={e('price') ? `price-err-${line.key}` : undefined}
            onChange={(ev) => onChange({ price: ev.target.value })}
            className="tabular"
          />
          {e('price') && (
            <p id={`price-err-${line.key}`} className="mt-1 text-xs text-red-600">
              {e('price')}
            </p>
          )}
        </div>
        {!billOfSupply && (
          <div>
            <label htmlFor={`gst-${line.key}`} className="mb-0.5 block h-4 text-xs text-zinc-500">
              GST
            </label>
            <GstRateSelect id={`gst-${line.key}`} value={line.gstRateBp} onChange={(ev) => onChange({ gstRateBp: Number(ev.target.value) })} />
          </div>
        )}
      </div>
      <div className="mt-2 flex items-end justify-between gap-3">
        <div className="w-32">
          <label htmlFor={`hsn-${line.key}`} className="mb-0.5 block text-xs text-zinc-500">
            HSN/SAC (optional)
          </label>
          <Input
            id={`hsn-${line.key}`}
            inputMode="numeric"
            maxLength={8}
            value={line.hsn ?? ''}
            invalid={!!e('hsn')}
            onChange={(ev) => onChange({ hsn: ev.target.value.replace(/\D/g, '') || null })}
            className="tabular h-9"
          />
        </div>
      <div className={cn('text-right text-xs text-zinc-500', lineTotal === null && 'invisible')}>
        <span className="tabular">
          {lineTotal !== null ? (billOfSupply ? formatINR(lineTotal) : `${formatINR(lineTotal)} + ${formatRate(line.gstRateBp)} GST`) : '-'}
        </span>
      </div>
      </div>
    </li>
  );
}
