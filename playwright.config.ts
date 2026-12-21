import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the real stack: compiled API (with the worker loops in-process, PDFs on a thread)
 * + the standalone Next.js server + Postgres from DATABASE_URL.
 * Build first: `npm run build`. Locally an already running stack on :3000/:4000 is reused.
 */
const WEB = process.env.WEB_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: WEB, trace: 'off', locale: 'en-IN' },
  projects: [
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
    { name: 'desktop', use: { viewport: { width: 1280, height: 860 } }, grep: /@desktop/ },
  ],
  webServer: [
    {
      command: 'node dist/api.js',
      url: 'http://localhost:4000/health',
      reuseExistingServer: !process.env.CI,
      env: { WORKER_IN_PROCESS: 'true', PDF_THREADS: '1', LOG_LEVEL: 'warn' },
      timeout: 60_000,
    },
    {
      command: 'node apps/web/.next/standalone/apps/web/server.js',
      url: WEB,
      reuseExistingServer: !process.env.CI,
      env: { PORT: '3000', HOSTNAME: '127.0.0.1' },
      timeout: 60_000,
    },
  ],
});
