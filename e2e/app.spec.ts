import { expect, test } from '@playwright/test';
import { createCustomerViaApi, createInvoiceViaApi, signupViaApi, stubWhatsApp } from './helpers';

test('signup → create (with validation) → share marks sent → customer pays via mock gateway → paid @desktop', async ({ page }) => {
  await stubWhatsApp(page);
  await page.goto('/signup');
  await page.getByLabel('Business name').fill('Sharma Kirana');
  await page.getByLabel('Email').fill(`flow+${Date.now()}@example.com`);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Create account' }).click();

  // Onboarding: no sample customer (it would consume a real GST number); a sample item is filled in.
  await expect(page).toHaveURL(/\/app\/invoices\/new\?welcome=1/);
  await expect(page.getByRole('combobox', { name: 'Customer' })).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Item 1' })).toHaveValue('Consulting (per hour)');

  // Validation: missing customer and a cleared price show text errors, and focus moves to the first invalid field.
  await page.getByLabel('Price (₹, before tax)').first().fill('');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  // Each problem is shown next to its field and listed in the error summary near the button.
  await expect(page.locator('p[role="alert"]', { hasText: 'Pick or add a customer' })).toBeVisible();
  await expect(page.locator('p', { hasText: 'Enter a price, e.g. 450 or 99.50' })).toBeVisible();
  const summary = page.getByRole('alert').filter({ hasText: /invoice isn.t created yet/ });
  await expect(summary).toContainText('Pick or add a customer');
  await expect(summary).toContainText('Enter a price, e.g. 450 or 99.50');
  await expect(page.locator(':focus')).toHaveAttribute('aria-invalid', 'true');

  // Inline-create a real customer, fix the price
  await page.getByRole('combobox', { name: 'Customer' }).fill('राहुल ट्रेडर्स');
  await page.getByRole('option', { name: /Add new customer/ }).click();
  await page.getByLabel('WhatsApp number').fill('9876543210');
  await page.getByRole('button', { name: 'Save customer' }).click();
  await page.getByLabel('Price (₹, before tax)').first().fill('1500');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();

  // Created, not yet sent
  await expect(page.getByText(/created\. Now send it/)).toBeVisible();
  await expect(page.getByText('Not sent', { exact: true })).toBeVisible();
  // Tapping WhatsApp is what marks it sent and records time-to-send
  const popup = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'WhatsApp' }).click();
  await (await popup).close();
  await expect(page.getByText(/^Sent · \d+s from opening the form$/)).toBeVisible();
  await expect(page.getByText('Sent', { exact: true })).toBeVisible();

  // Customer view → pay through the clearly-labelled mock gateway
  const publicUrl = await page.getByRole('link', { name: /Customer view/ }).getAttribute('href');
  await page.goto(publicUrl!.replace(/^https?:\/\/[^/]+/, ''));
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Sharma Kirana');
  await page.getByRole('button', { name: /^Pay / }).click();
  await expect(page.getByText('Mock payment gateway')).toBeVisible();
  await page.getByRole('button', { name: 'Pay (simulate success)' }).click();
  await expect(page.getByText('received. Thank you!')).toBeVisible({ timeout: 20_000 });
});

test('a draft can be resumed from the dashboard and from the new-invoice page', async ({ page }) => {
  await signupViaApi(page.request);
  await createCustomerViaApi(page.request, 'Draft Customer');
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Customer' }).fill('Draft');
  await page.getByRole('option', { name: /Draft Customer/ }).click();
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Hand-made soap');
  await page.getByLabel('Price (₹, before tax)').first().fill('120');
  await expect(page.getByText('Draft saved')).toBeVisible();
  await expect(page).toHaveURL(/draft=/); // refresh-safe

  await page.goto('/app');
  await expect(page.getByText('1 unsent draft')).toBeVisible();
  await page.getByRole('link', { name: 'Resume' }).click();
  await expect(page.getByText('Draft Customer', { exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Item 1' })).toHaveValue('Hand-made soap');
  await expect(page.getByLabel('Price (₹, before tax)').first()).toHaveValue('120');

  await page.goto('/app/invoices/new');
  await expect(page.getByRole('heading', { name: 'Unsent drafts' })).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('combobox', { name: 'Item 1' })).toHaveValue('Hand-made soap');
});

test('free plan: the 21st invoice shows the limit message, and existing invoices stay readable', async ({ page }) => {
  await signupViaApi(page.request);
  const customerId = await createCustomerViaApi(page.request, 'Limit Customer');
  for (let i = 0; i < 20; i++) expect((await createInvoiceViaApi(page.request, customerId, i)).status()).toBe(201);
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Customer' }).fill('Limit');
  await page.getByRole('option', { name: /Limit Customer/ }).click();
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Widget');
  await page.getByLabel('Price (₹, before tax)').first().fill('100');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page.getByText(/allows 20 new invoices a month/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Upgrade to Pro' })).toBeVisible();
  await page.goto('/app/invoices');
  await expect(page.getByRole('link', { name: /Limit Customer/ })).toHaveCount(20);
});

test('cancel issues a credit note; the customer page shows it as cancelled', async ({ page }) => {
  await signupViaApi(page.request);
  const customerId = await createCustomerViaApi(page.request, 'Cancel Customer');
  const inv = await (await createInvoiceViaApi(page.request, customerId)).json();
  await page.goto(`/app/invoices/${inv.id}`);
  await page.getByRole('button', { name: 'Cancel invoice' }).click();
  await page.getByLabel('Reason').fill('Wrong customer');
  await page.getByRole('button', { name: 'Cancel invoice' }).click();
  await expect(page.getByText(/with credit note CN\/\d\d-\d\d\/000001/).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'WhatsApp' })).toHaveCount(0);
  await page.goto(inv.publicUrl.replace(/^https?:\/\/[^/]+/, ''));
  await expect(page.getByText('This invoice was cancelled')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Pay / })).toHaveCount(0);
});

test('an unsaved new customer blocks Create with a visible message and focus on "Save customer"; saving lets it through @desktop', async ({ page }) => {
  await signupViaApi(page.request);
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Customer' }).fill('Unsaved Traders');
  await page.getByRole('option', { name: /Add new customer/ }).click();
  await page.getByLabel('WhatsApp number').fill('9876543210');
  await page.getByRole('combobox', { name: 'Item 1' }).fill('Widget');
  await page.getByLabel('Price (₹, before tax)').first().fill('100');

  // Create without saving the customer: not a silent no-op.
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  const inline = page.locator('#nc-blocked');
  await expect(inline).toBeVisible();
  await expect(inline).toHaveText('Save this customer first to create the invoice');
  await expect(inline).toHaveAttribute('role', 'alert');
  await expect(page.getByRole('button', { name: 'Save customer' })).toBeFocused();
  await expect(page).toHaveURL(/\/app\/invoices\/new/);
  await expect(page.getByRole('alert').filter({ hasText: /invoice isn.t created yet/ })).toContainText('Save this customer first');
  // Nothing typed was lost.
  await expect(page.getByLabel('Name')).toHaveValue('Unsaved Traders');
  await expect(page.getByLabel('WhatsApp number')).toHaveValue('9876543210');
  await expect(page.getByLabel('Price (₹, before tax)').first()).toHaveValue('100');

  // If the customer's name is missing, focus goes to that field instead.
  await page.getByLabel('Name').fill('');
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page.getByText("Enter the customer's name")).toBeVisible();
  await expect(page.getByLabel('Name')).toBeFocused();
  await page.getByLabel('Name').fill('Unsaved Traders');

  // Saving clears the alert; Create now succeeds.
  await page.getByRole('button', { name: 'Save customer' }).click();
  await expect(page.getByText('Unsaved Traders', { exact: true })).toBeVisible();
  await expect(inline).toHaveCount(0);
  await expect(page.getByText(/invoice isn.t created yet/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page).toHaveURL(/\/app\/invoices\/[0-9a-f-]+\?created=1/);
});

test('cancelling the unsaved new-customer form clears its alert', async ({ page }) => {
  await signupViaApi(page.request);
  await page.goto('/app/invoices/new');
  await page.getByRole('combobox', { name: 'Customer' }).fill('Someone');
  await page.getByRole('option', { name: /Add new customer/ }).click();
  await page.getByRole('button', { name: 'Create invoice' }).last().click();
  await expect(page.locator('#nc-blocked')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#nc-blocked')).toHaveCount(0);
  await expect(page.getByText('Pick or add a customer')).toHaveCount(0);
});
