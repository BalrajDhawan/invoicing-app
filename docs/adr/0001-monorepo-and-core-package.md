# ADR 0001: TypeScript monorepo with a shared `core` package

- Status: accepted
- Date: 2026-12-21

## Context
The brief fixes a TypeScript monorepo with `apps/web`, `apps/api`, `apps/worker` and `packages/shared`. The API and the
worker both need the payment-recording rule, the job queue, storage and DB access; the web app needs types, schemas
and tax math but must never import server code (pg, pdfkit).

## Decision
Add `packages/core` for server-only domain code (DB, create transaction, outbox, queue, payments, plans, storage,
gateways, metrics). `packages/shared` stays browser-safe; its PDF template is a separate entry point (`@inv/shared/pdf`)
so the web bundle never pulls pdfkit. Plain SQL with `pg`; `tsx` runs TypeScript directly in API and worker.

## Consequences
- One implementation of `recordCapturedPayment` used by webhooks, reconciliation and seed data.
- Same zod schemas validate the form in the browser and the request in the API; same `computeInvoice` shows live
  totals in the form and computes the stored totals.
- `tsx` at runtime adds start-up time and is less common in production than compiled JS; acceptable here, revisit with
  a bundler if cold starts matter.
