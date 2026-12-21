import { expect, test, type APIRequestContext } from '@playwright/test';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCustomerViaApi, createInvoiceViaApi, signupViaApi, stubWhatsApp } from './helpers';

const STORAGE = resolve(process.env.STORAGE_DIR ?? './storage');
const GSTIN = '27ABCDE1234F1Z0';

async function registered(request: APIRequestContext) {
  await signupViaApi(request);
  expect((await request.patch('/api/business', { data: { gstin: GSTIN } })).status()).toBe(200);
}

async function waitPdfReady(request: APIRequestContext, id: string) {
  for (let i = 0; i < 60; i++) {
    const r = await (await request.get(`/api/invoices/${id}`)).json();
    if (r.pdfStatus === 'ready') return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('PDF not ready');
}

test('Download PDF after the stored file was wiped: "Preparing PDF…", re-rendered, downloaded; never raw JSON (owner and public page)', async ({ page }) => {
  await registered(page.request);
  const me = await (await page.request.get('/api/auth/me')).json();
  const inv = await (await createInvoiceViaApi(page.request, await createCustomerViaApi(page.request))).json();
  await waitPdfReady(page.request, inv.id);
  const file = `${STORAGE}/${me.business.id}/${inv.id}/v1.pdf`;
  expect(existsSync(file)).toBe(true);
  rmSync(file); // what a restart on an ephemeral disk does

  await page.goto(`/app/invoices/${inv.id}`);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.getByText('Preparing PDF…')).toBeVisible();
  const d = await download;
  expect(d.suggestedFilename()).toBe(`${inv.number.replace(/\//g, '-')}.pdf`);
  expect(page.url()).toContain(`/app/invoices/${inv.id}`); // stayed on the page, no JSON tab
  expect(existsSync(file)).toBe(true);

  rmSync(file);
  await page.goto(inv.publicUrl.replace(/^https?:\/\/[^/]+/, ''));
  const d2 = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download PDF' }).click();
  await expect(page.getByText('Preparing PDF…')).toBeVisible();
  expect((await d2).suggestedFilename()).toMatch(/\.pdf$/);
  await expect(page.locator('body')).not.toContainText('pdfStatus');
});

test('no GSTIN: Bill of Supply without GST everywhere; adding a GSTIN switches to Tax Invoice @desktop', async ({ page }) => {
  await signupViaApi(page.request); // signup has no GSTIN
  await createCustomerViaApi(page.request, 'Bos Customer');
  await page.goto('/app/invoices/new');
  await expect(page.getByText(/You haven.t added a GSTIN, so this is a Bill of Supply without GST\. Add GSTIN in Settings to charge GST\./)).toBeVisible();
  await expect(page.getByLabel('GST', { exact: true })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Customer' }).fill('Bos');
  await page.getByRole('option', { name: /Bos Customer/ }).click();
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Tailoring');
  await page.getByLabel('Price ₹').first().fill('500');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page).toHaveURL(/\?created=1/);
  await expect(page.getByText('Bill of supply', { exact: true })).toBeVisible();
  await expect(page.getByText('Bill of Supply: no GST charged.')).toBeVisible();
  await expect(page.getByText('CGST')).toHaveCount(0);
  const publicUrl = await page.getByRole('link', { name: /Customer view/ }).getAttribute('href');
  await page.goto(publicUrl!.replace(/^https?:\/\/[^/]+/, ''));
  await expect(page.getByText('Bill of supply', { exact: true })).toBeVisible();
  await expect(page.getByText('Not registered under GST', { exact: true })).toBeVisible();
  await expect(page.getByText(/Place of supply: Maharashtra \(27\)/)).toBeVisible();

  // Add a GSTIN in Settings -> Tax Invoice with CGST + SGST
  await page.goto('/app/settings');
  await page.getByLabel('GSTIN').fill(GSTIN);
  await page.getByRole('button', { name: 'Save' }).first().click();
  await expect(page.getByText('Saved')).toBeVisible();
  await page.goto('/app/invoices/new');
  await expect(page.getByText(/Bill of Supply without GST/)).toHaveCount(0);
  await expect(page.getByLabel('GST', { exact: true }).first()).toBeVisible();
  await page.getByRole('combobox', { name: 'Customer' }).fill('Bos');
  await page.getByRole('option', { name: /Bos Customer/ }).click();
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Tailoring');
  await page.getByLabel('Price ₹').first().fill('500');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page).toHaveURL(/\?created=1/);
  await expect(page.getByText('Tax invoice', { exact: true })).toBeVisible();
  await expect(page.getByText('CGST', { exact: true })).toBeVisible();
});

test('owner-recorded UPI payment shows "Received (recorded by owner)", never "Paid", and is counted separately @desktop', async ({ page }) => {
  await registered(page.request);
  const inv = await (await createInvoiceViaApi(page.request, await createCustomerViaApi(page.request, 'Cash Customer'))).json();
  await page.request.post(`/api/invoices/${inv.id}/send`, { data: { channels: ['link'] } });
  await page.goto(`/app/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'Record a cash / UPI / bank payment' }).click();
  await expect(page.getByLabel('Amount received ₹')).toHaveValue((inv.totalPaise / 100).toFixed(2));
  await page.getByLabel('UPI').check();
  await page.getByLabel('Note (optional)').fill('UPI to shop QR');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Received (recorded by owner)', { exact: true })).toBeVisible();
  await expect(page.getByText('Recorded by you', { exact: true })).toBeVisible();
  await expect(page.getByText('Paid', { exact: true })).toHaveCount(0);
  await page.goto('/app');
  const card = page.locator('div').filter({ hasText: /^Recorded by you this month/ }).first();
  await expect(card).toContainText('₹118.00');
  await expect(page.locator('div').filter({ hasText: /^Paid online this month/ }).first()).toContainText('₹0.00');
  await page.goto(inv.publicUrl.replace(/^https?:\/\/[^/]+/, ''));
  await expect(page.getByText('Payment received')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Pay / })).toHaveCount(0);
  await expect(page.getByText('Paid', { exact: true })).toHaveCount(0);
});

test('inline validation while typing; bad input is never a silent ₹0; unusually large amounts ask for confirmation', async ({ page }) => {
  await registered(page.request);
  await createCustomerViaApi(page.request, 'Valid Customer');
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Sugar 50 kg');
  const qty = page.getByLabel('Qty').first();
  const price = page.getByLabel('Price ₹').first();
  await qty.fill('0');
  await expect(page.getByText('Quantity must be more than 0')).toBeVisible();
  await qty.fill('-2');
  await expect(page.getByText('Quantity must be more than 0')).toBeVisible();
  await qty.fill('2');
  await price.fill('99.999');
  await expect(page.getByText('Use up to 2 decimals (paise), e.g. 99.50')).toBeVisible();
  await expect(page.getByText(/1 item has a quantity or price to fix/)).toBeVisible();
  await price.fill('abc');
  await expect(page.getByText('Enter a number, e.g. 450 or 99.50')).toBeVisible();
  await price.fill('99.50');
  await expect(page.getByText(/to fix/)).toHaveCount(0);

  // Large amount: confirm before creating
  await page.getByRole('combobox', { name: 'Customer' }).fill('Valid');
  await page.getByRole('option', { name: /Valid Customer/ }).click();
  await qty.fill('1');
  await price.fill('2500000');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('is unusually large');
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Yes, create it' }).click();
  await expect(page).toHaveURL(/\?created=1/);
});

test('drafts are labelled by customer, else first item, else amount, and count started lines', async ({ page }) => {
  await registered(page.request);
  await page.goto('/app/invoices/new');
  await page.getByLabel('Price ₹').first().fill('200'); // unnamed line
  await expect(page.getByText('Draft saved')).toBeVisible();
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Hand soap');
  await expect(page.getByText('Draft saved')).toBeVisible();
  await page.goto('/app/invoices/new');
  const list = page.getByRole('heading', { name: 'Unsent drafts' }).locator('..');
  await expect(list).toContainText('Hand soap');
  await expect(list).toContainText('Draft for ₹236.00'); // 200 + 18% GST
  await expect(list).toContainText('1 item · ₹236.00');
  await expect(list).not.toContainText('0 items');
  await expect(list).not.toContainText('No customer yet');
});

test('home: "To collect (sent, unpaid)" excludes invoices that were never sent', async ({ page }) => {
  await registered(page.request);
  const c = await createCustomerViaApi(page.request, 'Home Customer');
  const a = await (await createInvoiceViaApi(page.request, c, 1)).json();
  await createInvoiceViaApi(page.request, c, 2);
  await page.request.post(`/api/invoices/${a.id}/send`, { data: { channels: ['whatsapp'] } });
  await page.goto('/app');
  const toCollect = page.locator('div').filter({ hasText: /^To collect \(sent, unpaid\)/ }).first();
  await expect(toCollect).toContainText('₹118.00');
  await expect(toCollect).toContainText('1 invoice');
  await expect(page.locator('div').filter({ hasText: /^Not sent yet/ }).first()).toContainText('1 created, not shared');
});

test('page titles are unique per page', async ({ page }) => {
  await stubWhatsApp(page);
  await registered(page.request);
  const inv = await (await createInvoiceViaApi(page.request, await createCustomerViaApi(page.request))).json();
  for (const [url, title] of [
    ['/app', 'Home · Parchi'],
    ['/app/invoices', 'Invoices · Parchi'],
    ['/app/invoices/new', 'New invoice · Parchi'],
    ['/app/settings', 'Settings · Parchi'],
    [`/app/invoices/${inv.id}`, `${inv.number} · Parchi`],
  ] as const) {
    await page.goto(url);
    await expect(page).toHaveTitle(title);
  }
  await page.goto(inv.publicUrl.replace(/^https?:\/\/[^/]+/, ''));
  await expect(page).toHaveTitle(new RegExp(`^Invoice ${inv.number.replace(/\//g, '\\/')} from `));
});
