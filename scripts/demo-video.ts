/**
 * Scripted product walkthrough with video recording (Playwright, Chromium, mobile viewport).
 *   signup -> create & send invoice -> public invoice page -> pay via MOCK gateway -> shows Paid -> PDF download
 * Requires the stack running (web on WEB_URL, API + worker). Outputs to docs/demo/.
 * Typing uses a per-key delay so the recording is watchable; the measured time is still a
 * scripted run, not a human user (see docs/PRODUCT.md for how real users are measured).
 */
import { mkdirSync, writeFileSync, renameSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const WEB = process.env.WEB_URL ?? 'http://localhost:3000';
const OUT = 'docs/demo';
const VID_TMP = `${OUT}/.video-tmp`;
const TYPE_DELAY = Number(process.env.TYPE_DELAY ?? 45);

async function main() {
  mkdirSync(OUT, { recursive: true });
  rmSync(VID_TMP, { recursive: true, force: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    locale: 'en-IN',
    acceptDownloads: true,
    recordVideo: { dir: VID_TMP, size: { width: 390, height: 844 } },
  });
  // wa.me never leaves the sandbox: the WhatsApp tap opens a stub page in a popup.
  await context.route('https://wa.me/**', (r: any) => r.fulfill({ contentType: 'text/html', body: '<html><body style="font-family:sans-serif;padding:24px">WhatsApp (stubbed in the demo)</body></html>' }));
  const page = await context.newPage();
  const shot = (name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
  const timings: Record<string, number | string> = {};

  // 1. Signup
  await page.goto(`${WEB}/signup`);
  await page.getByLabel('Business name').pressSequentially('Sharma Kirana Store', { delay: TYPE_DELAY });
  await page.getByLabel('State').selectOption('27');
  await page.getByLabel('Email').pressSequentially(`demo+${Date.now()}@example.com`, { delay: 20 });
  await page.getByLabel('Password').pressSequentially('demo-password-1', { delay: 20 });
  await shot('01-signup');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL(/\/app\/invoices\/new/);
  // Add a (fictitious) GSTIN so this walkthrough shows a Tax Invoice with IGST; without one the app issues a Bill of Supply.
  await page.request.patch(`${WEB}/api/business`, { data: { gstin: '27ABCDE1234F1Z0' } });
  await page.reload();

  // 2. Create (onboarding fills a sample item; the customer must be real, so it is added inline)
  await page.waitForURL(/\/app\/invoices\/new/);
  await page.getByRole('heading', { name: 'New invoice' }).waitFor();
  const formOpenedAt = Date.now();
  await page.getByRole('combobox', { name: 'Item 1' }).waitFor();
  await page.waitForTimeout(300);
  await shot('02-new-invoice-prefilled');

  // A new inter-state customer (shows inline create + IGST)
  await page.getByRole('combobox', { name: 'Customer' }).pressSequentially('राहुल ट्रेडर्स', { delay: TYPE_DELAY });
  await page.getByRole('option', { name: /Add new customer/ }).click();
  await page.getByLabel('WhatsApp number').pressSequentially('9876543210', { delay: TYPE_DELAY });
  await page.getByLabel('State').selectOption('29'); // Karnataka -> IGST
  await page.getByRole('button', { name: 'Save customer' }).click();
  await page.getByText('IGST · supply to Karnataka').waitFor();

  // Second line: a new item typed inline
  await page.getByLabel('Qty').first().fill('2');
  await page.getByRole('button', { name: 'Add item' }).click();
  await page.getByRole('combobox', { name: 'Item 2' }).pressSequentially('बासमती चावल 5kg', { delay: TYPE_DELAY });
  await page.getByLabel('Price ₹').nth(1).pressSequentially('649', { delay: TYPE_DELAY });
  await page.getByLabel('GST').nth(1).selectOption('500');
  await shot('03-new-invoice-filled');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();

  // 3. Created (status "Not sent") -> tap WhatsApp -> Sent
  await page.waitForURL(/\/app\/invoices\/[0-9a-f-]+\?created=1/);
  await page.getByText(/created\. Now send it/).waitFor();
  await page.waitForTimeout(400);
  await shot('04-invoice-created-share');
  const popup = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'WhatsApp' }).click();
  await (await popup).close();
  const banner = await page.getByText(/^Sent · \d+s from opening the form$/).textContent();
  timings.scriptedOpenToShareTapMs = Date.now() - formOpenedAt;
  timings.serverMeasured = banner?.match(/(\d+)s from/)?.[1] + 's';
  await page.waitForTimeout(400);
  await shot('04b-invoice-sent');
  await page.getByText('Download PDF').waitFor({ timeout: 30_000 });
  await shot('05-invoice-pdf-ready');
  const invoiceUrl = page.url().split('?')[0];
  const publicUrl = await page.getByRole('link', { name: /Customer view/ }).getAttribute('href');

  // 4. Customer view (public link) -> Pay via MOCK gateway
  await page.goto(publicUrl!);
  await page.getByRole('button', { name: /^Pay / }).waitFor();
  await shot('06-public-invoice');
  await page.getByRole('button', { name: /^Pay / }).click();
  await page.waitForURL(/mock-gateway\/checkout/);
  await page.getByText('Mock payment gateway').waitFor();
  await page.waitForTimeout(400);
  await shot('07-mock-checkout');
  await page.getByRole('button', { name: 'Pay (simulate success)' }).click();
  await page.waitForURL(/payment=processing/);
  await page.waitForTimeout(150);
  await shot('08-confirming-payment');
  const paidStart = Date.now();
  await page.getByText('received. Thank you!').waitFor({ timeout: 20_000 });
  timings.webhookToPaidVisibleMs = Date.now() - paidStart;
  await shot('09-public-paid');

  // 5. Back in the app: Paid badge, payment confirmed via webhook, PDF download
  await page.goto(invoiceUrl);
  await page.getByText(/confirmed via gateway webhook/).waitFor();
  await page.waitForTimeout(300);
  await shot('10-app-invoice-paid');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  const download = await downloadEvent;
  await download.saveAs(`${OUT}/invoice-from-demo.pdf`);
  const pdf = readFileSync(`${OUT}/invoice-from-demo.pdf`);
  if (pdf.subarray(0, 4).toString() !== '%PDF') throw new Error('PDF download did not return a PDF');
  timings.pdfBytes = pdf.length;

  await page.goto(`${WEB}/app`);
  await page.getByText('Recent invoices').waitFor();
  await page.waitForTimeout(500);
  await shot('11-dashboard');

  await context.close();
  await browser.close();
  const vid = readdirSync(VID_TMP).find((f) => f.endsWith('.webm'));
  if (vid) renameSync(`${VID_TMP}/${vid}`, `${OUT}/walkthrough.webm`);
  rmSync(VID_TMP, { recursive: true, force: true });
  writeFileSync(`${OUT}/timings.json`, JSON.stringify({ ranAt: new Date().toISOString(), typeDelayMs: TYPE_DELAY, ...timings }, null, 2));
  console.log(timings);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
