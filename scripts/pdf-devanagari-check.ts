/**
 * Renders a sample invoice with Devanagari (Hindi) item names and the rupee sign using the
 * embedded Noto fonts, writes docs/pdf-check/sample.pdf, and prints render time.
 * Visual check: docs/pdf-check/sample-*.png (rendered with pdftoppm when available).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { renderInvoicePdf } from '@inv/shared/pdf';
import { computeInvoice } from '@inv/shared';

const lines = [
  { description: 'बासमती चावल (Basmati rice) 5 kg', hsn: '1006', quantity: 2, unitPricePaise: 64900, gstRateBp: 500 },
  { description: 'शुद्ध देसी घी — 1 लीटर', hsn: '0405', quantity: 1, unitPricePaise: 72000, gstRateBp: 1200 },
  { description: 'किताबें और स्टेशनरी', hsn: '4901', quantity: 3, unitPricePaise: 15000, gstRateBp: 0 },
  { description: 'क्षत्रिय ट्रेडर्स — श्री कृष्ण प्रिंटिंग', hsn: '9989', quantity: 1, unitPricePaise: 250000, gstRateBp: 1800 },
  { description: 'Plain English item with ₹ sign in name', hsn: '9983', quantity: 1.5, unitPricePaise: 100000, gstRateBp: 1800 },
];
const c = computeInvoice(lines, '27', '27');

async function main() {
  const data = {
    number: 'INV/26-27/000123',
    issueDate: '2026-12-21',
    dueDate: '2027-01-05',
    supplyType: c.supplyType,
    business: { name: 'शर्मा किराना स्टोर', gstin: '27ABCDE1234F1Z0', address: 'Shop 4, MG Road, Pune', stateCode: '27', phone: '9876543210' },
    customer: { name: 'राहुल वर्मा', gstin: null, address: 'Kothrud, Pune', stateCode: '27', phone: '9123456780' },
    lines: c.lines.map((l) => ({ ...l, hsn: l.hsn ?? null })),
    subtotalPaise: c.subtotalPaise,
    cgstPaise: c.cgstPaise,
    sgstPaise: c.sgstPaise,
    igstPaise: c.igstPaise,
    totalPaise: c.totalPaise,
    amountPaidPaise: 0,
    notes: 'धन्यवाद! Thank you for your business. Pay via UPI: sharma@upi',
    showBranding: true,
  };
  await renderInvoicePdf(data); // warm-up (font parsing)
  const times: number[] = [];
  let pdf: Buffer = Buffer.alloc(0);
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    pdf = await renderInvoicePdf(data);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  mkdirSync('docs/pdf-check', { recursive: true });
  writeFileSync('docs/pdf-check/sample.pdf', pdf);
  console.log(`size=${pdf.length} bytes, render p50=${times[10].toFixed(1)}ms max=${times[19].toFixed(1)}ms`);
  try {
    execFileSync('pdftoppm', ['-png', '-r', '110', 'docs/pdf-check/sample.pdf', 'docs/pdf-check/sample']);
    console.log('PNG written to docs/pdf-check/');
  } catch {
    console.log('pdftoppm not available; open the PDF manually');
  }
}
main();
