import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { createCustomerViaApi, createInvoiceViaApi, signupViaApi } from './helpers';

/** axe-core on the main screens; fails on serious or critical violations. */
test('no serious or critical axe violations on the main screens @desktop', async ({ page }) => {
  await signupViaApi(page.request);
  const customerId = await createCustomerViaApi(page.request, 'Axe Customer');
  const inv = await (await createInvoiceViaApi(page.request, customerId)).json();
  const checkout = await (await page.request.post(`/api/public/invoices/${inv.publicUrl.split('/i/')[1]}/checkout`, { data: {} })).json();
  const pages: Array<[string, string]> = [
    ['dashboard', '/app'],
    ['invoices', '/app/invoices'],
    ['new invoice', '/app/invoices/new'],
    ['invoice detail', `/app/invoices/${inv.id}`],
    ['settings', '/app/settings'],
    ['public invoice', inv.publicUrl.replace(/^https?:\/\/[^/]+/, '')],
    ['mock checkout', `/mock-gateway/checkout/${checkout.orderId}`],
    ['login', '/login'],
    ['signup', '/signup'],
  ];
  const report: string[] = [];
  for (const [name, url] of pages) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const r = await new AxeBuilder({ page }).analyze();
    for (const v of r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')) {
      report.push(`${name}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')}`);
    }
  }
  expect(report, report.join('\n')).toEqual([]);
});
