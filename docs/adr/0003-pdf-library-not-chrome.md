# ADR 0003: Render PDFs with pdfkit in worker threads, not headless Chrome

- Status: accepted
- Date: 2026-12-21

## Context
Goal: PDF ready within 30 s at month-end (2,500 invoices/min at target), and running cost below 25% of revenue.
Chrome renders take seconds and hundreds of MB each; at the target burst that is ~100 concurrent renders.

## Decision
pdfkit with embedded Noto Sans + Noto Sans Devanagari, run in a fixed pool of worker threads (never on the API event
loop), storing to `tenant/invoice/vN.pdf` with create-if-absent. Strings are split into script runs because neither
font covers both Latin and Devanagari.

## Consequences
- Measured ~80 ms per invoice per thread (load demo), ~100 ms for a Devanagari-heavy invoice.
- Devanagari shaping checked visually and correct for the sample (reph, matra reordering, conjuncts). Mixed-script
  baselines are slightly misaligned (cosmetic). Other Indic scripts not tested.
- Fallback if a script/template is not handled well: a small Chrome pool used only for those invoices, chosen by
  script detection. Not built.
- Templates are code, not HTML/CSS; design changes need a developer.
