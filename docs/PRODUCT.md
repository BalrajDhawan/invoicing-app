# Product: how the design serves the goals

## Goals and the levers in this build

| Goal | Levers built | Levers planned |
|---|---|---|
| New signups reaching 3 invoices in week one: 12% → 25% | Sample customer + items on signup, prefilled first invoice, one-screen create, WhatsApp send, autosaved drafts, activation events | Day-2 / day-5 nudges, "resume your draft" reminders, import customers from contacts |
| Revenue ₹12 lakh → ₹40 lakh / month | Payment links on every invoice, partial payments, Pro plan (no branding, reminders), plan versions with 30-day notice | Reminders as the main Pro hook, multi-user, payment-collection fee share, annual plans |
| PDF ready within 30 s even at month-end | Async PDF via outbox + queue, pdfkit in worker threads, per-tenant fairness, priorities | Autoscale on queue age |
| Zero downtime at FY end | FY in the counter key (no rollover job), stateless app, forward-only migrations | Runbook in [INFRA.md](INFRA.md) |
| Running cost 75% → < 25% of revenue | Library PDF (~80 ms) instead of Chrome, workers that can scale to near zero | Cost levers in [INFRA.md](INFRA.md) |

## Activation: 12% → 25% of signups reach 3 invoices in week one

What stops a new shop owner from reaching three invoices is the blank form and not knowing what to type. The build:

1. **Signup asks four things** (business name, state, email, password). State is needed for CGST/SGST vs IGST, so we
   ask once instead of failing later. GSTIN, address and logo can wait.
2. **Onboarding samples:** signup creates two sample items and lands on `/app/invoices/new?welcome=1` with the first
   item filled and the cursor in the customer field. There is deliberately **no sample customer**: an invoice to a fake
   customer would consume a real, immutable GST invoice number and count towards the free limit. The owner types the
   customer they are billing today and adds them inline (name + WhatsApp number), so the first invoice is a real one.
3. **One screen, sensible defaults:** customer, items, and a sticky total + "Create & send" bar. Dates, notes and due
   date are collapsed with defaults (today; due in the business's default days). GST rate defaults to the business
   default; picking a saved item fills price, HSN and rate.
4. **Autocomplete with inline create:** typing a new customer or item name offers "Add …" right in the dropdown;
   new items typed on a line are saved automatically after the invoice is created, so invoice #2 is faster than #1.
5. **WhatsApp first:** after creating, the invoice is "Not sent" and the main button is "WhatsApp" (a `wa.me` link with
   the invoice message and public link). Tapping it (or Copy link / Email) is what marks the invoice sent. This is how
   small businesses already talk to customers.
6. **Customers can view without the PDF:** the public page is HTML and opens fast on any phone; the PDF is a download.
7. **Drafts can be resumed:** the form autosaves to the server about 1 s after a change (and to this device's storage
   as a fallback), keeps the draft id in the URL so a refresh resumes it, and offers "Unsent drafts → Resume / Discard"
   on the new-invoice page and the dashboard. Offline, a draft reopens from the device copy. Drafts expire after 30 days
   on the server and 7 days on the device. Retrying a failed create reuses the same idempotency key, so a double tap or
   a retry never makes two invoices. Covered by an end-to-end test (`e2e/app.spec.ts`).

**Measurement:** `events` table with `signup`, `first_invoice_created`, `invoice_sent` (with `createToSendMs` and channels)
and `third_invoice_in_week_one` (once per business). Activation rate = businesses with `third_invoice_in_week_one` /
businesses with `signup`, by signup week. Example query:

```sql
SELECT date_trunc('week', s.created_at) AS cohort,
       count(*) AS signups,
       count(t.id) AS activated,
       round(100.0 * count(t.id) / count(*), 1) AS pct
FROM events s
LEFT JOIN events t ON t.business_id = s.business_id AND t.name = 'third_invoice_in_week_one'
WHERE s.name = 'signup'
GROUP BY 1 ORDER BY 1;
```

**Planned nudges** (scheduler + notify workers already exist): day 1 evening "your draft is waiting" if a draft exists
and nothing was sent; day 2 "send your next invoice in 30 seconds" with a deep link to a pre-filled form using the last
customer; day 5 a tip about payment links. Every nudge is an experiment with a holdout group so its effect on the 25%
goal is measurable.

## The under-60-seconds flow and how it is measured

Directive 2: a shop owner with no training creates and sends an invoice in under 60 seconds.

- **Clock starts** when the create form opens and **stops** when the owner first shares the invoice (WhatsApp, Copy
  link or Email). It is computed as the client's monotonic form duration (`performance.now()`, dropped if over 30
  minutes) plus `sent_at - created_at` on the server clock, so a wrong phone clock cannot distort it. Stored per invoice
  in `events.props.createToSendMs` on the first send only, shown after sharing ("Sent · 24s from opening the form"),
  as a median on the Settings page, and logged by the API.
- **Product metric:** p50 and p90 of `createToSendMs` for first invoices and for all invoices, by cohort. Target:
  p90 < 60 s for first invoices.
- **Scripted check:** the Playwright walkthrough (`npm run demo:video`) times the flow with per-keystroke delays
  (45 ms) and inline-creates a new customer with a Hindi name and a new item. Its result is in
  `docs/demo/timings.json`. This is a scripted run, not a usability test, so it shows that the UI and API add only a
  few seconds, not how long a person takes. The real measure is the production metric above, plus moderated tests
  with five shop owners before launch.

### Expected impact and how to test it

These are estimates to size experiments, not measured results.

| Change | Hypothesis | Rough expected lift on "3 invoices in week one" |
|---|---|---|
| Prefilled first invoice + inline customer create | removes the blank-form drop-off on day 0 | +3 to +5 points |
| WhatsApp-first sharing, "Not sent" nudge on the detail page | more first invoices actually reach a customer | +1 to +3 points |
| Resume-draft card + day-1 "draft waiting" message | recovers abandoned first invoices | +1 to +2 points |
| Day-2 / day-5 nudges with a pre-filled form for the last customer | pulls invoices 2 and 3 into week one | +2 to +4 points |

Together that is a plausible path from 12% to ~20–25%, not a guarantee. **Sizing:** to detect a 3-point lift from a
12% baseline (12% → 15%) at 5% significance and 80% power needs about **2,000 signups per arm** (two-proportion
z-test). At an assumed ~3,000 signups a month that is roughly 6 weeks per two-arm test, so tests should be run one at a
time on the biggest levers first, or as a multi-arm test with a shared control. Every nudge gets a holdout group.

## Revenue: ₹12 lakh → ₹40 lakh / month

Today 2,400 paying of 80,000 (3%), ≈ ₹500/month each. At 2,00,000 businesses, ₹40 lakh needs ~8,000 paying at
~₹500 (4% conversion), or fewer at a higher ARPU. Levers:

1. **Get paid faster → reason to pay.** Every invoice has a Pay button (UPI, cards, netbanking through the gateway),
   partial payments are supported, and status is reliable: "Paid" appears only when the gateway confirms, recorded once
   even with duplicate or late webhooks, and missed webhooks are recovered by reconciliation. A trustworthy "who owes me"
   dashboard is the hook for the paid plan.
2. **Automatic reminders (Pro):** WhatsApp/email reminders before and after the due date, stopped automatically when the
   invoice is paid. The worker and dedupe are built; delivery uses a mock adapter.
3. **Branding removal (Pro):** free invoices carry a small "Made with Parchi" line (PDF and public page). This is also a
   growth loop: every free invoice is seen by another business.
4. **Multi-user (Pro, planned):** staff accounts with roles for shops with a counter and an accountant.
5. **Limits that never punish:** the free plan limits *new* invoices (20/month). Hitting the limit shows an upgrade
   prompt but never hides or locks existing invoices, downloads or exports (directive 3). Downgrade is read-only for
   creation beyond the limit, never deletion.
6. **Pricing changes with 30 days' notice:** prices and limits live in `plan_versions` with `effective_at`. Scheduling a
   change for existing users is rejected unless it takes effect ≥ 30 days later, and a notice row is written for every
   affected business in the same transaction; a job emails them and the dashboard shows a banner (directive 5). This lets
   pricing experiments run safely.
7. **Planned:** annual plans (discount for prepaying), a small fee share on payment collection where the gateway allows
   it, accountant/CA export packs (GSTR-1 ready CSV) as a Pro feature.

## Compliance items not built

- **E-invoicing (IRN):** businesses above the e-invoicing turnover threshold (currently ₹5 crore) must register B2B
  invoices on the IRP and print the IRN and signed QR code. Plan: an `e_invoice` worker job after create (async, so
  directive 1 holds), store IRN/ack/QR on the invoice, re-render the PDF as version 2, and block "send" for those
  businesses until the IRN exists. Not built.
- **Signature:** the PDF has a "For <business> / Authorised signatory" block; a digital signature (DSC) is not applied.

## Directives → where they are enforced

| Directive | Enforced by | Tested by |
|---|---|---|
| 1. Create never blocked by PDF/background failures | Create transaction only touches Postgres; outbox → queue → worker; failed PDF becomes `failed` with retry | `tests/invoices.test.ts` (outbox row, pdf pending), load demo |
| 2. Create and send in < 60 s | One-screen flow, samples, autocomplete, WhatsApp; `createToSendMs` measured | Playwright walkthrough timing |
| 3. Free user never loses access | Limits only in `createInvoice`; reads, PDF, public page, export never plan-checked | `tests/plans.test.ts`, `tests/api.test.ts` |
| 4. "Paid" only on confirmed payment | Only `recordCapturedPayment` (verified webhook or reconciliation) can make an invoice "Paid"; authorized ≠ paid. Cash/UPI outside the gateway is "Received (recorded by owner)", never "Paid" | `tests/payments.test.ts`, `tests/gst-and-receipts.test.ts`, load demo |
| 5. 30 days' notice for price/limit changes | `validatePlanChange` + `schedulePlanVersion` + notices | `tests/plans.test.ts`, `tests/api.test.ts` |
