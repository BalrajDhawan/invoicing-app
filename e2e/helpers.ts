import { expect, type APIRequestContext, type Page } from '@playwright/test';

export async function signupViaApi(request: APIRequestContext, name = 'E2E Store') {
  const email = `e2e+${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`;
  const res = await request.post('/api/auth/signup', { data: { email, password: 'password123', businessName: name, stateCode: '27' } });
  expect(res.status()).toBe(201);
  return { email };
}

export async function createCustomerViaApi(request: APIRequestContext, name = 'Real Customer') {
  const res = await request.post('/api/customers', { data: { name, phone: '9876543210', stateCode: '27' } });
  expect(res.status()).toBe(201);
  return (await res.json()).id as string;
}

export async function createInvoiceViaApi(request: APIRequestContext, customerId: string, i = 0) {
  return request.post('/api/invoices', {
    headers: { 'idempotency-key': `e2e-${Date.now()}-${i}-${Math.random()}` },
    data: { customerId, lines: [{ description: 'Widget', quantity: 1, unitPricePaise: 10000, gstRateBp: 1800 }] },
  });
}

/** WhatsApp links open wa.me; never leave the test environment. */
export async function stubWhatsApp(page: Page) {
  await page.context().route('https://wa.me/**', (r) => r.fulfill({ contentType: 'text/html', body: '<html><body>wa.me stub</body></html>' }));
}
