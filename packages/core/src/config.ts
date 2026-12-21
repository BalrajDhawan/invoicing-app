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
  mockKeySecret: env('MOCK_GATEWAY_KEY_SECRET', 'mock-key-secret'),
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
  secureCookies: bool('SECURE_COOKIES', process.env.NODE_ENV === 'production'),
  allowInsecureCookies: bool('ALLOW_INSECURE_COOKIES', false),
  /** Which proxy hops to trust for client IPs: 'loopback' (Next.js rewrite on the same host), a hop count, or CIDRs. */
  trustProxy: env('TRUST_PROXY', 'loopback'),
  /** Run SQL migrations when the API/worker boots. Production sets false and runs `npm run migrate` as a pre-deploy step. */
  runMigrations: bool('RUN_MIGRATIONS', true),
};

const DEV_DEFAULTS: Record<string, string> = {
  SESSION_SECRET: 'dev-session-secret-change-me',
  PUBLIC_LINK_SECRET: 'dev-public-link-secret-change-me',
  ADMIN_TOKEN: 'dev-admin-token',
  MOCK_GATEWAY_WEBHOOK_SECRET: 'mock-webhook-secret',
  MOCK_GATEWAY_KEY_SECRET: 'mock-key-secret',
};

/**
 * Refuse to start in production with a dev default or empty secret, or with non-Secure cookies
 * (unless ALLOW_INSECURE_COOKIES=true, which docker compose on http://localhost sets explicitly).
 */
export function assertProductionConfig(c = config) {
  if (c.env !== 'production') return;
  const problems: string[] = [];
  const values: Record<string, string> = {
    SESSION_SECRET: c.sessionSecret,
    PUBLIC_LINK_SECRET: c.publicLinkSecret,
    ADMIN_TOKEN: c.adminToken,
  };
  if (c.paymentGateway === 'mock') {
    values.MOCK_GATEWAY_WEBHOOK_SECRET = c.mockWebhookSecret;
    values.MOCK_GATEWAY_KEY_SECRET = c.mockKeySecret;
  } else {
    values.RAZORPAY_WEBHOOK_SECRET = c.razorpayWebhookSecret;
    values.RAZORPAY_KEY_SECRET = c.razorpayKeySecret;
  }
  for (const [k, v] of Object.entries(values)) {
    if (!v || v === DEV_DEFAULTS[k] || v.length < 16) problems.push(`${k} is missing, a dev default, or shorter than 16 characters`);
  }
  if (!c.secureCookies && !c.allowInsecureCookies) problems.push('SECURE_COOKIES must be true in production');
  if (problems.length) {
    throw new Error(`Refusing to start in production:\n - ${problems.join('\n - ')}`);
  }
}
export type Config = typeof config;
