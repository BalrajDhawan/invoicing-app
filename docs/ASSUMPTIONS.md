# Assumptions

Made without being able to ask. Each one is easy to change.

## Product and domain
1. **Invoice number format:** the brief's example `INV/2026-27/000123` is 18 characters, but GST rule 46 allows at
   most 16. Used `INV/26-27/000123` (exactly 16). The prefix is per business, 1–3 characters. If a business ever
   exceeds 999,999 invoices in a year, the prefix is shortened so the number still fits.
2. **Financial year** is Indian (1 April – 31 March) and is decided by the invoice date in IST. The invoice date
   must be in the current FY, not in the future (1 day tolerance), and not before the previous invoice in the series.
   No grace window for back-dating last year's invoices in early April (would be configurable).
2a. **Cancellation** is a full-value credit note in its own series (`CN/26-27/000001`), only for invoices with no
   payment received. Partial credit notes and debit notes are not built.
2b. **E-invoicing (IRN)** for businesses above the turnover threshold is out of scope (plan in PRODUCT.md).
3. **States, CGST/SGST vs IGST:** place of supply = the customer's state. Same state as the business → CGST + SGST
   (half the rate each); different state → IGST. A customer with no state (unregistered B2C walk-in) is treated as
   same-state. Export / SEZ / reverse charge are out of scope.
4. **Rounding:** tax is computed per line and rounded half-up to the paisa, then summed. No rounding of the invoice
   total to the nearest rupee.
5. **GST rates offered:** GST 2.0 rationalised rates from 22 September 2025: main slabs 0, 5, 18 and 40 %, plus 0.25 %
   and 3 % for specific goods. The dropdown (one list, shared by the invoice form and Settings) shows these in
   ascending order: 0, 0.25, 3, 5, 18, 40 %. The legacy 12 % and 28 % slabs stay selectable under a separate "Older
   rates" group, because credit notes and corrections for supplies made before the change, and a few transitional
   items, can still need them; the API also accepts them. Default rate is configurable per business.
5a. **No GSTIN = unregistered = Bill of Supply** with no GST at all (see TRADEOFFS 3d). The composition scheme is out
   of scope. GSTINs are validated for format, check digit and state prefix.
6. **Quantity** up to 3 decimals; money is integer paise everywhere (DB `bigint`, JS `number`, safe below 2^53).
7. **Free plan limit:** 20 new invoices per calendar month (IST). Pro: ₹499/month, unlimited, no branding,
   reminders. These numbers are placeholders for the pricing team; they live in `plan_versions`.
7a. **No sample customer at onboarding** (only sample items), so the first invoice is always to a real customer.
7b. **Seed and demo data are fictitious:** shop and customer names are generic Indian business names, phone numbers
   follow the obviously made-up pattern 98000 00xxx, and GSTINs use the textbook PAN `ABCDE1234F` (or sequential
   `AAAF?000?` PANs) with a correct check digit so they pass validation without belonging to anyone.
7c. **Owner-recorded receipts** (cash, UPI to the shop's own account, bank transfer) are taken on the owner's word and
   kept apart from gateway payments (see TRADEOFFS 0).
8. **"Draft"** in the brief's state machine is an unnumbered, mutable row in `invoice_drafts` (autosaved). Creating
   the invoice gives it a number and makes it immutable with status `issued`; "Send" moves it to `sent`. So the actual
   machine is `draft (separate table) → issued → sent → partially_paid → paid`, plus `overdue` derived from the due
   date. A payment can arrive before "send" (e.g. the link was shared another way), so `issued → paid` is allowed.
9. **"Send"** = the owner shares the invoice: tapping the WhatsApp `wa.me` link (WhatsApp cannot be sent
   automatically without the WhatsApp Business API), copying the public link, or emailing it (mock/log adapter).
10. **Time to send** = monotonic client form duration (clamped to 30 min) + server-measured create→first-share time,
    stored in `events.props.createToSendMs`.
11. **Activation event "third invoice in week one"** = the business's 3rd invoice is created within 7 days of signup.
12. **Reminders** are a Pro feature: 2 days before due, on the due date, 3 and 7 days after (WhatsApp if a phone is
    known, else email; mock adapter).
13. **Billing for Pro** is out of scope; "Upgrade" in the UI switches the plan directly (labelled demo).

## Technical
14. **One user per business** in the build (the schema keys users to a business; multi-user is a Pro feature in the plan).
15. **Sessions:** random 32-byte token in an httpOnly, SameSite=Lax cookie; only its SHA-256 is stored. CSRF relies on
    SameSite=Lax plus JSON-only mutation endpoints. Production adds a CSRF token for cookie-authenticated mutations.
16. **Public links** are `base64url(invoice uuid).HMAC` — unguessable and revocable by rotating the secret; no expiry
    (customers open old links months later). Per-link revocation would need a nonce column.
17. **Admin endpoints** use a static token header. Production: SSO + audit log.
18. **Rate limiting** is assumed at the edge (WAF / API gateway) in production; the build has the per-tenant create
    concurrency limiter and an in-memory login throttle (10 failures per IP + email per 15 minutes). Signup still
    reveals that an email is registered (409); login does not (same response and timing for unknown emails).
19. **Local hosting assumptions:** Postgres 16, Node 22. The load demo machine is a shared 4 vCPU VM, so absolute
    numbers are indicative; the ratios and the correctness checks are the point.
20. **Prices in the cost model** are approximate AWS Mumbai (ap-south-1) list prices from memory and need checking
    with the AWS pricing calculator before budgeting; the current cost breakdown (75% of revenue) was not given, so the
    "today" column is an assumption.
