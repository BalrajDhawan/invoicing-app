# Trade-offs and directive conflicts

Each entry says what the directive or constraint is, what it blocks or forces, what was chosen, and what it costs.

## 0. Cash and UPI paid outside the gateway vs "paid only when confirmed" (directive 4)

- **The conflict:** most small-shop customers pay cash at the counter or by UPI straight to the shop's own QR.
  No gateway sees that money, so under directive 4 ("paid only when payment is confirmed, never on a guess") the app
  can never mark those invoices "Paid". Ignoring it would leave the owner's books permanently "unpaid"; letting the
  owner tick "Paid" would break the directive.
- **Chosen:** a separate, owner-recorded status. On an invoice, "Record a cash / UPI / bank payment" stores amount,
  method (cash, UPI to own account, bank transfer), date received and a note in `owner_receipts`, and writes an
  `owner_receipt_recorded` event (who, what, when). An invoice covered by such receipts becomes
  **"Received (recorded by owner)"**: violet, never green, never the word "Paid". "Paid" stays reserved for
  gateway-confirmed money (verified webhook or reconciliation). The home screen counts the two separately:
  "Paid online this month (gateway-confirmed)" and "Recorded by you this month (cash, UPI, bank)". The customer's page
  says "Payment received", not "Paid", and offers no Pay button. Mixed cases work: part online, rest in cash →
  "Received (recorded by owner)"; online covers it all → "Paid".
- **Cost:** owner-recorded receipts are trusted on the owner's word (no bank-statement matching). They cannot be edited
  or deleted yet (mistakes need a correction flow, not built), and an invoice with any receipt cannot be cancelled
  until a removal flow exists. Code: `packages/core/src/payments.ts` (`recordOwnerReceipt`),
  `packages/core/src/settlement.ts`; tests: `tests/gst-and-receipts.test.ts`, `e2e/round2.spec.ts`.

## 1. "Creating an invoice is never blocked by a slow PDF or a background failure" → PDF is asynchronous

- **Chosen:** `POST /invoices` commits invoice + lines + counter + an outbox row in one transaction and returns 201.
  PDF rendering, email, analytics and item saving happen later in the worker.
- **Cost:** for a few seconds after creating, the PDF is "Preparing…". The UI says so and polls every 1.5 s, and the
  share actions (WhatsApp, link, public HTML page) work right away because the customer page is HTML and does not
  need the PDF. In the load demo, p50 PDF latency was about 5 s and the max about 10 s with 500 invoices at once
  (see [LOAD_TEST.md](LOAD_TEST.md)). With no burst, a PDF is ready in well under a second.
- **Also costs:** an outbox relay, a job queue and a status column (`pdf_status`: pending → ready/failed) to maintain.
  A PDF that keeps failing ends as `failed` (dead-lettered job) with a Retry button; the invoice itself is unaffected.

## 2. Gapless invoice numbering vs throughput

- **Constraint:** GST invoice numbers must be unique and consecutive per financial year (and ≤ 16 characters).
- **Chosen:** a counter row per (business, FY), incremented with `INSERT … ON CONFLICT DO UPDATE … RETURNING` inside the
  create transaction. A rollback returns the number, so there are no gaps. Format `INV/26-27/000123` = 16 characters
  (the brief's `INV/2026-27/000123` is 18, so the year is shortened; see [ASSUMPTIONS.md](ASSUMPTIONS.md)).
- **Cost:** creates for one business are serialized on that row. A sequence or pre-allocated number blocks would be
  faster but leave gaps on rollback. Mitigations: the critical section is kept short (lines and outbox are written
  before the counter row is locked, using a deferred FK), and an in-process per-tenant limiter keeps a burst from one
  business from holding all DB connections. Measured: one business can create a few hundred invoices a second on a
  4 vCPU machine; the busiest real tenants create about 180 a month. Different businesses never contend.
- **Not done:** numbering at "send" time instead of create (would let drafts be numbered lazily) — drafts already
  live in a separate unnumbered table, so it isn't needed.

## 3a. "Sent" means shared, not created

- Create leaves an invoice `issued` ("Not sent"); it becomes `sent` only when the owner taps WhatsApp, Copy link or
  Email. Marking it sent at create time would report a send that has not happened. Time-to-send = the client's **monotonic** form duration (`performance.now()`, dropped
  if over 30 minutes) + `sent_at - created_at` on the **server** clock, recorded on the first share only. A wrong
  phone clock cannot corrupt it. Cost: a WhatsApp tap is recorded when the link is opened, not when the message
  is actually sent inside WhatsApp (which we cannot observe).

## 3b. Invoice dates are constrained

- Invoice dates must be in the current financial year, not in the future (1 day tolerance), and not earlier than the
  previous invoice in the series (checked under the counter lock), so numbers follow date order and nobody can open a
  past or future FY series. Cost: a back-dated invoice for last FY in the first days of April is refused; a
  configurable grace window (e.g. until the GSTR-1 due date) would be the fix, not built.

## 3d. GST registration: Tax Invoice vs Bill of Supply

- A business with **no GSTIN** is not registered under GST and cannot charge it. Its documents are **"BILL OF SUPPLY"**:
  no CGST/SGST/IGST lines, no tax in the totals, every line stored at 0 % (the API forces this whatever the client
  sends), and the PDF says "Supplier is not registered under GST". The create form hides the GST rate per line and
  shows one line: "You haven't added a GSTIN, so this is a Bill of Supply without GST. Add GSTIN in Settings to charge
  GST." With a GSTIN (validated, including its check digit and that its first two digits match the business's state)
  documents are **"TAX INVOICE"** as before. The PDF and the public page always show the supplier's legal name,
  address, state and GSTIN (or "Not registered under GST"), the customer's GSTIN when known, and the place of supply.
- **Out of scope:** the **composition scheme**. A composition dealer is registered (has a GSTIN) but may not collect
  tax and must issue a Bill of Supply with "composition taxable person, not eligible to collect tax on supplies".
  The app would treat such a business as a normal registered one; supporting it needs a "composition" flag on the
  business. Also out of scope: exempt and nil-rated supplies by a registered supplier on the same document, reverse
  charge, exports.
- Numbering: Bills of Supply and Tax Invoices share the business's gapless FY series.

## 3c. No sample customer; cancellation by credit note

- Onboarding creates only sample items, never a sample customer: an invoice to a fake customer would consume a real,
  immutable GST invoice number. The first invoice must go to a real customer (added inline), and any customer flagged `is_sample` is rejected by the API.
- Issued invoices cannot be edited or deleted (a trigger blocks UPDATE of every tax, date and identity column, and
  DELETE). **Cancel** issues a credit note for the full amount in its own gapless series (`CN/26-27/000001`) and marks
  the invoice `void`; allowed only when no payment was received (refund first). Partial credit notes are not built.

## 3. "Paid only when payment is confirmed" vs a fast, reassuring UI

- **Chosen:** `paid` / `partially_paid` are set only by `recordCapturedPayment`, which is called from a webhook whose
  HMAC signature was verified over the raw body, or from reconciliation against the gateway's API. `payment.authorized`
  never counts. Returning from checkout shows "Confirming your payment with the bank…" and polls; it does not show "Paid".
- **Cost:** the customer may wait a second or two after paying before "Paid" appears (about 1.8 s in the recorded demo
  walkthrough). If a webhook is lost, the invoice stays unpaid until the next reconciliation run (every 5 minutes in the
  worker); the public page keeps polling and tells the customer not to pay again instead of offering Pay a second time. Cash / UPI received outside the gateway is recorded separately by the owner (section 0).
- **Payments we cannot match are never swallowed.** Our `payment_orders` row is written before the gateway call and
  its id travels in the order's notes/receipt; a payment for an order whose id we never stored is matched by the
  signed `orderRef`/`invoiceId` notes. If it still cannot be matched, the webhook answers **503 and the event is not
  marked consumed**, so the gateway retries, and `payment_anomalies_total{kind="unknown_order"}` fires an alert.
- **Wrong currency or a payment whose notes point at another invoice** (or arrives for a cancelled invoice) is stored
  as `status = mismatch` with a reason, never added to the invoice, and alerts. **Refunds** (`refund.processed`) and
  **lost disputes** reduce `amount_paid` through the same locked path, so "paid" can go back to "partially paid" or
  "sent". A refund that arrives before its capture is retried (503) until the capture is recorded.
- **Reconciliation** keeps a watermark that advances only after a successful run and always re-covers the last 15
  minutes, plus a daily 7-day sweep, so an outage of any length is caught up; a failed scheduled run retries in 30 s.
- **Duplicates:** `payment_events UNIQUE(gateway, event_id)` makes redelivery a no-op; `payments UNIQUE(gateway,
  gateway_payment_id)` covers different events about the same payment (`payment.captured` and `order.paid`) and
  reconciliation. The brief says `UNIQUE(gateway_payment_id)`; the gateway is included in the key so a second gateway
  can never collide. Overpayments are recorded (the money arrived) and flagged `overpaid` for a refund flow.

## 4. Mock payment gateway instead of Razorpay

- **Constraint:** no Razorpay keys.
- **Chosen:** a `PaymentGateway` interface with a **mock gateway** (clearly labelled in code and on its checkout page)
  that keeps its own books in a separate `mock_gateway` schema, emits webhooks in Razorpay's payload format and
  signature scheme (`X-Razorpay-Signature` = hex HMAC-SHA256 of the raw body, `X-Razorpay-Event-Id`), can duplicate,
  reorder or drop deliveries, and has a Razorpay-style `GET /payments?from&to&count&skip` for reconciliation.
  `RazorpayGateway` is a skeleton that shares the verification and parsing code with the mock.
- **Cost:** the Razorpay adapter has not been run against Razorpay. Real-world details not exercised: Razorpay
  Checkout.js on the public page, refunds, disputes, settlement reports, webhook IP allowlisting.

## 5. Postgres job queue in the build instead of SQS / BullMQ

- **Chosen for the build:** a `jobs` table with `FOR UPDATE SKIP LOCKED`, leases (`locked_until`) with a reaper,
  exponential backoff with jitter, `dead` status after `max_attempts`, dedupe keys for active jobs, two priorities
  (interactive 0, bulk 10), and per-tenant fairness (a tenant at its running cap is skipped while other tenants
  wait; if only capped tenants have work, the cap is lifted so workers never idle).
- **Why:** one less moving part to run locally and on free hosting, and the outbox → job enqueue commits in the same
  transaction (exactly-once enqueue without two-phase commit).
- **Cost at scale:** polling and the fairness subquery put load on the primary database; at 2,500 invoices a minute
  this is roughly 100–200 job state changes a second, which Postgres handles, but it competes with the business
  workload and needs vacuum tuning. **Production plan:** SQS (standard queues per priority; fairness by sharding
  big tenants to their own queue or using SQS fair queues / message groups) or BullMQ on ElastiCache with per-tenant
  group limits. The outbox stays; only the relay's publish target changes. See [ADR 0002](adr/0002-postgres-queue-in-build.md).

## 6. PDF library (pdfkit) instead of headless Chrome — and the Devanagari result

- **Chosen:** pdfkit with embedded Noto Sans and Noto Sans Devanagari (OFL, in `packages/shared/fonts`), rendered in
  worker threads (with a 20 s render timeout and automatic thread replacement), never on the API event loop.
- **Measured, same machine and content** (`scripts/chrome-pdf-bench.ts`, `docs/load-results/pdf-bench.json`):
  pdfkit p50 ~91 ms per invoice; **warm** Chromium (browser reused, new page per invoice) p50 ~50 ms, with the
  browser tree at ~600 MB PSS. **So the library is not faster per render than a warm browser** for a simple invoice;
  typical published Chrome figures (seconds per render) come from setups that launch a browser per render or render many
  pages at once, which is not what was measured here. The library wins on memory (tens of MB per thread vs ~600 MB per warm browser), image size, and having no
  browser processes to pool, supervise and restart. In the 512 MB container test the whole app (web + API +
  in-process worker with one PDF thread) peaked at ~241 MiB; a warm Chromium would not fit alongside it.
- **Devanagari shaping — honest result:** checked visually at 300 dpi (`docs/pdf-check/sample-1.png`). pdfkit (via
  fontkit's OpenType shaping) renders correctly: reph (शर्मा), the i-matra reordering (किराना, प्रिंटिंग), conjuncts
  (शुद्ध, क्षत्रिय, श्री, कृष्ण) and anusvara. The ₹ sign renders from Noto Sans.
  **Problems found and what was done:**
  1. Noto Sans Devanagari has no Latin glyphs and Noto Sans has no Devanagari, and pdfkit has no per-glyph font
     fallback, so a mixed string such as `बासमती चावल (Basmati rice)` first rendered the Latin part as empty boxes.
     Fixed by splitting each string into script runs and switching fonts per run (`splitScriptRuns`).
  2. Remaining cosmetic issue: in mixed-script lines the Devanagari run sits slightly higher than the Latin run,
     because pdfkit positions each run by its font's ascent. Readable, but not typographically perfect. Not fixed.
     Related: pdfkit cannot right-align a string made of several font runs (the runs overlap), which showed up in
     the signature block ("For <Devanagari business name>"); mixed-script text is therefore always left-aligned.
  3. Not tested: other Indic scripts (Tamil, Bengali, Gujarati…), right-to-left text, and complex Devanagari edge cases
     beyond the sample. **Fallback (documented, not built):** a small pool of headless Chrome workers used only for
     templates or scripts that the library cannot shape correctly, selected per invoice by script detection, so the
     common case stays cheap.

## 7. "Zero downtime at the next financial year-end" cannot be shown on free hosting

- The build cannot demonstrate zero downtime: the Render free tier sleeps when idle, has one instance, and restarts
  on deploy. What the build does provide: FY rollover is data, not a deploy (the counter key includes the FY computed
  in IST, tested at the 31 March 18:30 UTC boundary), migrations are forward-only and run under an advisory lock, and
  the app is stateless apart from Postgres and object storage. The production plan (blue/green, expand-contract
  migrations, change freeze, pre-scaling, March load test) is in [INFRA.md](INFRA.md).

## 8. "A free user never loses access" vs limits and cost

- Limits gate only `POST /invoices` (402 with a message that existing invoices stay available). Reading, PDF download,
  the public page, sharing and CSV export are never plan-gated, including after a downgrade (tested over HTTP).
- **Cost:** storage for free users' PDFs is kept indefinitely. Mitigation is storage tiering (S3 lifecycle to
  Infrequent Access / Glacier Instant Retrieval) and re-rendering on demand if a file is ever missing
  (`requeueMissingPdf`), not deletion.

## 9. "Any pricing or limit change gets 30 days' notice" blocks immediate price cuts

- The rule is applied literally: any change to price or limit for a plan with existing businesses is rejected unless
  `effective_at ≥ now + 30 days`, including decreases and limit increases. This blocks an immediate goodwill price cut.
  If the business wants that, the fix is a separate "promotion/credit" mechanism (not built), not an exception in the rule.
- Notices: on scheduling, a `plan_change_notices` row is written for every affected business in the same transaction
  and a fan-out job emails them in batches (idempotent; a safety-net task re-enqueues unsent notices).

## 10. Single public URL on Render (web + API + worker in one container)

- **For hosting only.** Next.js and the API run in one container (Next rewrites `/api/*` to the API on localhost),
  and `WORKER_IN_PROCESS=true` runs the worker loops in the API process — PDF rendering is still on worker threads.
- **Cost:** a PDF burst competes with API requests for the same small CPU; local disk is ephemeral, so stored PDFs
  disappear on restart (they are re-rendered on demand). Production runs web, API and workers as separate services
  and stores PDFs in S3/R2.

## 11. Other smaller choices

- **Plain SQL with `pg`** instead of an ORM/query builder: the hot path is a handful of hand-written statements where
  lock order matters; an ORM would hide that.
- **`tsx` at runtime** instead of a compile step for API/worker: simpler monorepo, pdfkit's font files and worker
  threads work without bundler configuration. Costs a little start-up time.
- **Read pool:** list/dashboard/export use a separate pool (the read replica in production). Invoice detail reads use
  the primary so a page opened right after create never misses the invoice because of replica lag.
- **Credit notes** are documented, not built: issued invoices are immutable (enforced by a trigger), so corrections
  must be credit notes referencing the original invoice, with their own gapless series.
- **Customer/item autocomplete** uses `lower(name) LIKE '%q%'` scoped by business; fine per tenant at this size,
  `pg_trgm` GIN index in production.
