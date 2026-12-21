import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Minimal .env loader (no dependency). Existing process.env values win. */
function loadDotEnv() {
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    const p = resolve(dir, '.env');
    if (existsSync(p)) {
      for (const line of readFileSync(p, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
      return;
    }
    dir = resolve(dir, '..');
  }
}
loadDotEnv();

const env = (k: string, d: string) => process.env[k] ?? d;
const num = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const bool = (k: string, d: boolean) => (process.env[k] ? process.env[k] === 'true' || process.env[k] === '1' : d);

export const config = {
  env: env('NODE_ENV', 'development'),
  databaseUrl: env('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/invoicing'),
  dbPoolSize: num('DB_POOL_SIZE', 20),
  apiPort: num('API_PORT', 4000),
  apiHost: env('API_HOST', '0.0.0.0'),
  publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:3000'),
  sessionSecret: env('SESSION_SECRET', 'dev-session-secret-change-me'),
  publicLinkSecret: env('PUBLIC_LINK_SECRET', 'dev-public-link-secret-change-me'),
  adminToken: env('ADMIN_TOKEN', 'dev-admin-token'),
  paymentGateway: env('PAYMENT_GATEWAY', 'mock') as 'mock' | 'razorpay',
  mockWebhookSecret: env('MOCK_GATEWAY_WEBHOOK_SECRET', 'mock-webhook-secret'),
  mockWebhookUrl: env('MOCK_GATEWAY_WEBHOOK_URL', 'http://localhost:4000/webhooks/mock'),
  razorpayKeyId: env('RAZORPAY_KEY_ID', ''),
  razorpayKeySecret: env('RAZORPAY_KEY_SECRET', ''),
  razorpayWebhookSecret: env('RAZORPAY_WEBHOOK_SECRET', ''),
  storageDriver: env('STORAGE_DRIVER', 'local') as 'local' | 's3',
  storageDir: env('STORAGE_DIR', './storage'),
  s3Bucket: env('S3_BUCKET', ''),
  s3Region: env('S3_REGION', 'auto'),
  s3Endpoint: env('S3_ENDPOINT', ''),
  workerConcurrency: num('WORKER_CONCURRENCY', 8),
  pdfThreads: num('PDF_THREADS', 3),
  workerInProcess: bool('WORKER_IN_PROCESS', false),
  emailProvider: env('EMAIL_PROVIDER', 'log'),
  logLevel: env('LOG_LEVEL', 'info'),
  secureCookies: bool('SECURE_COOKIES', false),
};
export type Config = typeof config;
