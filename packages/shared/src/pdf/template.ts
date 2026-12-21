import PDFDocument from 'pdfkit';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatAmount } from '../money';
import { stateName } from '../states';
import { documentTitle, formatRate } from '../tax';
import type { PdfInvoiceData } from '../types';

// Source layout: packages/shared/src/pdf -> ../../fonts. Compiled bundle: dist/*.js -> ./fonts.
const FONT_DIR =
  process.env.FONT_DIR ??
  [new URL('../../fonts/', import.meta.url), new URL('./fonts/', import.meta.url)]
    .map((u) => fileURLToPath(u))
    .find((d) => existsSync(d + 'NotoSans-Regular.ttf')) ??
  fileURLToPath(new URL('../../fonts/', import.meta.url));

/** Fonts are read once per process / worker thread and reused for every document. */
let fontCache: Record<string, Buffer> | null = null;
function fonts(): Record<string, Buffer> {
  if (!fontCache) {
    fontCache = {
      Body: readFileSync(FONT_DIR + 'NotoSans-Regular.ttf'),
      Bold: readFileSync(FONT_DIR + 'NotoSans-Bold.ttf'),
      Deva: readFileSync(FONT_DIR + 'NotoSansDevanagari-Regular.ttf'),
      DevaBold: readFileSync(FONT_DIR + 'NotoSansDevanagari-Bold.ttf'),
    };
  }
  return fontCache;
}

// Script_Extensions also covers the danda (।, U+0964) and other marks shared with related scripts.
const DEVANAGARI = /\p{Script_Extensions=Devanagari}/u;

const LATIN_LETTER = /[A-Za-z\u00C0-\u024F\u20B9]/;

/** pdfkit has no per-glyph font fallback, so pick the font per text run by script. */
function fontFor(text: string, bold = false): string {
  if (DEVANAGARI.test(text)) return bold ? 'DevaBold' : 'Deva';
  return bold ? 'Bold' : 'Body';
}

/**
 * Noto Sans Devanagari has no Latin letters, Noto Sans has no Devanagari.
 * Split a string into runs: Devanagari letters -> Devanagari font, Latin letters and the
 * rupee sign -> Latin font, neutral characters (digits, spaces, punctuation) stay with the
 * run they are in so words are not broken up.
 */
export function splitScriptRuns(s: string): Array<{ deva: boolean; text: string }> {
  const runs: Array<{ deva: boolean; text: string }> = [];
  for (const ch of s) {
    const isDeva = DEVANAGARI.test(ch);
    const isLatin = LATIN_LETTER.test(ch);
    const last = runs[runs.length - 1];
    if (!last) runs.push({ deva: isDeva, text: ch });
    else if ((isDeva && !last.deva) || (isLatin && last.deva)) runs.push({ deva: isDeva, text: ch });
    else last.text += ch;
  }
  return runs;
}

const rupee = (paise: number) => `₹${formatAmount(paise)}`;

function fmtDate(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso + (iso.length === 10 ? 'T00:00:00Z' : ''));
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function renderInvoicePdf(data: PdfInvoiceData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 40,
      info: { Title: `Invoice ${data.number}`, Author: data.business.name, CreationDate: new Date(0) },
      compress: true,
    });
    const f = fonts();
    for (const [name, buf] of Object.entries(f)) doc.registerFont(name, buf);

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 40;
    const right = doc.page.width - 40;
    const width = right - left;
    type TextOpts = PDFKit.Mixins.TextOptions & { bold?: boolean; size?: number };
    const text = (s: string, x: number, y: number, opts: TextOpts = {}) => {
      const { bold, size, ...rest } = opts;
      const runs = splitScriptRuns(s);
      doc.fontSize(size ?? 9);
      if (runs.length <= 1) {
        doc.font(fontFor(s, bold)).text(s, x, y, rest);
        return;
      }
      runs.forEach((r, i) => {
        const font = r.deva ? (bold ? 'DevaBold' : 'Deva') : bold ? 'Bold' : 'Body';
        const o = { ...rest, continued: i < runs.length - 1 };
        if (i === 0) doc.font(font).text(r.text, x, y, o);
        else doc.font(font).text(r.text, o);
      });
    };
    /** Height of a possibly mixed-script string; the Devanagari font is taller, so measure with it when present. */
    const heightOf = (s: string, w: number, bold = false) => {
      doc.font(fontFor(s, bold));
      return doc.heightOfString(s, { width: w });
    };

    const docType = data.documentType ?? 'tax_invoice';
    const taxInvoice = docType === 'tax_invoice';
    // Header: supplier's legal name, address, state and GSTIN (or that it is not registered).
    text(data.business.name, left, 40, { bold: true, size: 16, width: width * 0.6 });
    let y = doc.y + 2;
    const bizLines = [
      data.business.address,
      `${stateName(data.business.stateCode)} (${data.business.stateCode})`,
      data.business.gstin ? `GSTIN: ${data.business.gstin}` : 'Not registered under GST',
      data.business.phone ? `Phone: ${data.business.phone}` : null,
    ].filter(Boolean) as string[];
    for (const l of bizLines) {
      text(l, left, y, { width: width * 0.6, size: 9 });
      y = doc.y + 1;
    }
    text(documentTitle(docType), left + width * 0.6, 40, { bold: true, size: 14, width: width * 0.4, align: 'right' });
    text(data.number, left + width * 0.6, 62, { bold: true, size: 11, width: width * 0.4, align: 'right' });
    text(`Date: ${fmtDate(data.issueDate)}`, left + width * 0.6, 80, { width: width * 0.4, align: 'right' });
    if (data.dueDate) text(`Due: ${fmtDate(data.dueDate)}`, left + width * 0.6, 93, { width: width * 0.4, align: 'right' });

    y = Math.max(y, 112) + 10;
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#d4d4d8').lineWidth(0.7).stroke();
    y += 10;

    // Bill to
    text('BILL TO', left, y, { bold: true, size: 8 });
    y = doc.y + 2;
    text(data.customer.name, left, y, { bold: true, size: 11, width: width * 0.6 });
    y = doc.y + 1;
    const custLines = [
      data.customer.address,
      data.customer.stateCode ? `${stateName(data.customer.stateCode)} (${data.customer.stateCode})` : null,
      data.customer.gstin ? `GSTIN: ${data.customer.gstin}` : null,
      data.customer.phone ? `Phone: ${data.customer.phone}` : null,
    ].filter(Boolean) as string[];
    for (const l of custLines) {
      text(l, left, y, { width: width * 0.6 });
      y = doc.y + 1;
    }
    text(
      `Place of supply: ${stateName(data.customer.stateCode ?? data.business.stateCode)} (${data.customer.stateCode ?? data.business.stateCode})` +
        (taxInvoice ? ` · ${data.supplyType === 'intra' ? 'CGST + SGST' : 'IGST'}` : ''),
      left + width * 0.5,
      y - 12,
      { width: width * 0.5, align: 'right', size: 8 },
    );
    y += 12;

    // Line items table
    const cols = taxInvoice
      ? [
          { key: '#', w: 0.05, align: 'left' as const },
          { key: 'Item', w: 0.33, align: 'left' as const },
          { key: 'HSN', w: 0.09, align: 'left' as const },
          { key: 'Qty', w: 0.07, align: 'right' as const },
          { key: 'Rate', w: 0.12, align: 'right' as const },
          { key: 'Taxable', w: 0.12, align: 'right' as const },
          { key: 'GST', w: 0.08, align: 'right' as const },
          { key: 'Amount', w: 0.14, align: 'right' as const },
        ]
      : [
          { key: '#', w: 0.05, align: 'left' as const },
          { key: 'Item', w: 0.45, align: 'left' as const },
          { key: 'HSN', w: 0.1, align: 'left' as const },
          { key: 'Qty', w: 0.1, align: 'right' as const },
          { key: 'Rate', w: 0.14, align: 'right' as const },
          { key: 'Amount', w: 0.16, align: 'right' as const },
        ];
    const drawRow = (cells: string[], rowY: number, bold = false) => {
      let x = left;
      let maxH = 0;
      cells.forEach((c, i) => {
        const w = cols[i].w * width;
        doc.fontSize(8.5);
        const h = heightOf(c, w - 6, bold);
        text(c, x + 3, rowY, { width: w - 6, align: cols[i].align, bold, size: 8.5 });
        maxH = Math.max(maxH, h);
        x += w;
      });
      return rowY + maxH + 6;
    };
    doc.rect(left, y, width, 18).fill('#f4f4f5');
    doc.fillColor('#18181b');
    y = drawRow(cols.map((c) => c.key), y + 5, true);
    for (const line of data.lines) {
      if (y > doc.page.height - 200) {
        doc.addPage();
        y = 40;
      }
      const tax = line.cgstPaise + line.sgstPaise + line.igstPaise;
      y = drawRow(
        taxInvoice
          ? [
              String(line.position),
              line.description,
              line.hsn ?? '',
              String(line.quantity),
              formatAmount(line.unitPricePaise),
              formatAmount(line.taxablePaise),
              `${formatRate(line.gstRateBp)}\n${formatAmount(tax)}`,
              formatAmount(line.totalPaise),
            ]
          : [String(line.position), line.description, line.hsn ?? '', String(line.quantity), formatAmount(line.unitPricePaise), formatAmount(line.totalPaise)],
        y,
      );
      doc.moveTo(left, y - 3).lineTo(right, y - 3).strokeColor('#e4e4e7').lineWidth(0.5).stroke();
    }

    // Totals
    y += 8;
    const tx = left + width * 0.55;
    const tw = width * 0.45;
    const totalRow = (label: string, value: string, bold = false, size = 9) => {
      text(label, tx, y, { width: tw * 0.55, bold, size });
      text(value, tx + tw * 0.55, y, { width: tw * 0.45, align: 'right', bold, size });
      y = doc.y + 3;
    };
    if (taxInvoice) {
      totalRow('Taxable value', rupee(data.subtotalPaise));
      if (data.supplyType === 'intra') {
        totalRow('CGST', rupee(data.cgstPaise));
        totalRow('SGST', rupee(data.sgstPaise));
      } else {
        totalRow('IGST', rupee(data.igstPaise));
      }
    }
    doc.moveTo(tx, y).lineTo(right, y).strokeColor('#a1a1aa').lineWidth(0.7).stroke();
    y += 5;
    totalRow('Total', rupee(data.totalPaise), true, 12);
    if (data.amountPaidPaise > 0) {
      totalRow('Paid', rupee(data.amountPaidPaise));
      totalRow('Balance due', rupee(Math.max(0, data.totalPaise - data.amountPaidPaise)), true);
    }

    if (!taxInvoice) {
      y += 6;
      text('Supplier is not registered under GST. No GST is charged on this bill of supply.', left, y, { width: width * 0.6, size: 8 });
      y = doc.y;
    }

    if (data.notes) {
      y += 10;
      text('Notes', left, y, { bold: true, size: 8 });
      text(data.notes, left, doc.y + 2, { width: width * 0.6 });
    }

    // Signature block (rule 46 asks for the supplier's signature or digital signature on the tax invoice).
    // Left-aligned inside a right-hand box: pdfkit cannot right-align mixed-script runs (they overlap).
    const sigY = Math.max(doc.y + 30, doc.page.height - 160);
    const sigX = left + width * 0.65;
    text('For', sigX, sigY, { width: width * 0.35, size: 8 });
    text(data.business.name, sigX, sigY + 11, { width: width * 0.35, bold: true, size: 9 });
    doc.moveTo(sigX, sigY + 56).lineTo(right, sigY + 56).strokeColor('#a1a1aa').lineWidth(0.5).stroke();
    text('Authorised signatory', sigX, sigY + 60, { width: width * 0.35, size: 8 });

    // Footer is drawn inside the bottom margin; zero the margin so pdfkit does not add a page.
    doc.page.margins.bottom = 0;
    const footY = doc.page.height - 50;
    text('This is a computer-generated invoice.', left, footY, { size: 7.5, width, align: 'center', lineBreak: false });
    if (data.showBranding) {
      text('Made with Parchi · free invoicing for small businesses', left, footY + 12, {
        size: 7.5,
        width,
        align: 'center',
        lineBreak: false,
      });
    }
    doc.end();
  });
}
