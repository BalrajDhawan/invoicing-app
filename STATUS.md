# Status

_Last updated: 2026-12-21_

## Done
- Monorepo scaffold (npm workspaces): `packages/shared`, `packages/core`, `apps/api`, `apps/worker`
- Shared: money (integer paise), GST tax math (CGST+SGST / IGST), FY invoice numbering (<= 16 chars), zod schemas, pdfkit template with embedded Noto fonts (Devanagari checked)
- Core: Postgres schema + migrator, idempotent create transaction, gapless FY counter, outbox, Postgres job queue (SKIP LOCKED, leases, retries, dead-letter, tenant fairness), storage interface (local + S3/R2), payments (webhook + reconciliation, unique constraints), plans with 30-day notice rule
- API: auth (cookie sessions), customers/items/drafts/invoices/send/pdf/export, public invoice routes, webhooks, mock gateway, admin
- Worker: outbox relay, PDF thread pool, notifications (log adapter), reminders, reconciliation, plan notices, lease reaper
- Manual smoke test: signup -> create -> idempotent replay -> 409 on changed body -> send -> PDF -> checkout -> duplicate/out-of-order webhooks -> dropped webhook recovered by reconciliation

## In progress
- vitest suite

## Next
- Web app (Next.js), load demo, docs, Playwright video, Docker/Render files

## Known gaps
- (filled in as work lands)
