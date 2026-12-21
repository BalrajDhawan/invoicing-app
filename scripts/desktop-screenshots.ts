/** Desktop screenshots of the seeded big tenant (run `npm run seed` first). Writes docs/demo/desktop-*.png */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const WEB = process.env.WEB_URL ?? 'http://localhost:3000';

async function main() {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })).newPage();
  await page.goto(`${WEB}/login`);
  await page.getByLabel('Email').fill('demo@parchi.test');
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.getByText('Recent invoices').waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'docs/demo/desktop-dashboard.png' });
  await page.goto(`${WEB}/app/invoices`);
  await page.getByRole('tab', { name: 'Overdue' }).click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'docs/demo/desktop-invoices-overdue.png' });
  await page.goto(`${WEB}/app/invoices/new`);
  await page.getByRole('heading', { name: 'New invoice' }).waitFor();
  await page.getByRole('combobox', { name: 'Customer' }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'docs/demo/desktop-new-invoice-autocomplete.png' });
  await browser.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
