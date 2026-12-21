/**
 * Small benchmark behind the "library vs headless Chrome" numbers in docs/SCALING.md.
 * Same machine, same invoice content: pdfkit (our template) vs Chromium page.pdf() on an equivalent HTML invoice.
 *   npx tsx scripts/chrome-pdf-bench.ts      -> prints JSON and writes docs/load-results/pdf-bench.json
 * Chromium is measured warm (browser already running, new page per render), which flatters Chrome;
 * cold launch time is reported separately.
 */
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { renderInvoicePdf } from '@inv/shared/pdf';
import { computeInvoice, formatINR } from '@inv/shared';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const N = Number(process.env.N ?? 30);
const lines = [
  { description: 'बासमती चावल (Basmati rice) 5 kg', hsn: '1006', quantity: 2, unitPricePaise: 64900, gstRateBp: 500 },
  { description: 'शुद्ध देसी घी — 1 लीटर', hsn: '0405', quantity: 1, unitPricePaise: 72000, gstRateBp: 1200 },
  { description: 'LED bulb 9W (box of 10)', hsn: '8539', quantity: 3, unitPricePaise: 99000, gstRateBp: 1800 },
];
const c = computeInvoice(lines, '27', '27');
const data = {
  number: 'INV/26-27/000123', issueDate: '2026-12-21', dueDate: '2027-01-05', supplyType: c.supplyType,
  business: { name: 'शर्मा किराना स्टोर', gstin: '27ABCDE1234F1Z0', address: 'Shop 4, MG Road, Pune', stateCode: '27', phone: '9876543210' },
  customer: { name: 'राहुल वर्मा', gstin: null, address: 'Kothrud, Pune', stateCode: '27', phone: '9123456780' },
  lines: c.lines.map((l) => ({ ...l, hsn: l.hsn ?? null })),
  subtotalPaise: c.subtotalPaise, cgstPaise: c.cgstPaise, sgstPaise: c.sgstPaise, igstPaise: c.igstPaise, totalPaise: c.totalPaise,
  amountPaidPaise: 0, notes: 'Thank you', showBranding: true,
};
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:'Noto Sans','Noto Sans Devanagari',sans-serif;font-size:12px;margin:40px}table{width:100%;border-collapse:collapse}
td,th{padding:6px;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}h1{font-size:20px}</style></head><body>
<h1>${data.business.name}</h1><div>GSTIN ${data.business.gstin}</div><h2>TAX INVOICE ${data.number}</h2>
<p>Bill to: ${data.customer.name}</p><table><tr><th>#</th><th>Item</th><th>HSN</th><th class=r>Qty</th><th class=r>Rate</th><th class=r>Amount</th></tr>
${data.lines.map((l) => `<tr><td>${l.position}</td><td>${l.description}</td><td>${l.hsn}</td><td class=r>${l.quantity}</td><td class=r>${formatINR(l.unitPricePaise)}</td><td class=r>${formatINR(l.totalPaise)}</td></tr>`).join('')}
</table><p class=r>CGST ${formatINR(data.cgstPaise)} · SGST ${formatINR(data.sgstPaise)} · <b>Total ${formatINR(data.totalPaise)}</b></p></body></html>`;

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];
const r1 = (x: number) => Math.round(x * 10) / 10;

async function main() {
  // pdfkit
  await renderInvoicePdf(data as any);
  const lib: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = performance.now();
    await renderInvoicePdf(data as any);
    lib.push(performance.now() - t);
  }

  // Chromium
  const t0 = performance.now();
  const browser = await chromium.launch();
  const launchMs = performance.now() - t0;
  const ch: number[] = [];
  let pdfBytes = 0;
  for (let i = 0; i < N + 1; i++) {
    const t = performance.now();
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4' });
    await page.close();
    if (i > 0) ch.push(performance.now() - t); // first render is warm-up
    pdfBytes = pdf.length;
  }
  // Proportional set size (PSS) of the Chromium process tree: shared pages are split, not double counted (Linux).
  let chromeRssMb: number | null = null;
  try {
    const out = execSync(
      `for p in $(pgrep -f 'chrom(e|ium)'); do grep -s '^Pss:' /proc/$p/smaps_rollup | awk '{print $2}'; done | awk '{s+=$1} END {print s}'`,
      { shell: '/bin/bash' },
    ).toString().trim();
    chromeRssMb = Number(out) / 1024;
  } catch {}
  await browser.close();

  const res = {
    ranAt: new Date().toISOString(),
    renders: N,
    pdfkit: { p50Ms: r1(pct(lib, 50)), p95Ms: r1(pct(lib, 95)) },
    chromium: { coldLaunchMs: r1(launchMs), warmP50Ms: r1(pct(ch, 50)), warmP95Ms: r1(pct(ch, 95)), browserTreePssMb: chromeRssMb === null ? null : r1(chromeRssMb), pdfBytes },
    note: 'Single render at a time on one core; Chromium warm (browser reused, new page per invoice).',
  };
  mkdirSync('docs/load-results', { recursive: true });
  writeFileSync('docs/load-results/pdf-bench.json', JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 2));
}
main();
