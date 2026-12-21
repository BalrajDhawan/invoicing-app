# ADR 0004: Payment status changes only from verified gateway data

- Status: accepted
- Date: 2026-12-21

## Context
Directive 4: an invoice shows "paid" only when payment is confirmed. Gateways deliver webhooks at least once, possibly
out of order, sometimes never.

## Decision
One function, `recordCapturedPayment`, is the only writer of `amount_paid` and payment status. It runs from (a) a
webhook whose HMAC-SHA256 signature over the raw body is valid, for `payment.captured` / `order.paid`, or (b)
reconciliation against the gateway's list-payments API. It locks the invoice row, inserts into `payments` with
`UNIQUE(gateway, gateway_payment_id)` and recomputes status. `payment_events UNIQUE(gateway, event_id)` drops
redeliveries before any work. `payment.authorized` is stored but never counted. Overpayments are recorded and flagged.

## Consequences
- Duplicates, reordering and concurrent deliveries cannot double count (tested, and asserted in the load demo with
  ~3,000 deliveries).
- If webhooks stop arriving, invoices stay unpaid until reconciliation (every 5 min) — slower, never wrong.
- Cash and UPI received outside the gateway are recorded by the owner as a separate status, "Received (recorded by
  owner)", which never shows as "Paid" (see TRADEOFFS section 0).
