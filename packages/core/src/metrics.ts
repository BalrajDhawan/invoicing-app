import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const invoiceCreateSeconds = new client.Histogram({
  name: 'invoice_create_seconds',
  help: 'Latency of POST /invoices (server side)',
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});
export const httpRequestSeconds = new client.Histogram({
  name: 'http_request_seconds',
  help: 'HTTP request latency by route',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});
export const pdfRenderSeconds = new client.Histogram({
  name: 'pdf_render_seconds',
  help: 'PDF render time in the worker thread',
  buckets: [0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5],
  registers: [registry],
});
export const pdfReadySeconds = new client.Histogram({
  name: 'pdf_ready_seconds',
  help: 'Invoice created -> PDF stored',
  buckets: [0.5, 1, 2, 5, 10, 20, 30, 60, 120],
  registers: [registry],
});
export const webhookTotal = new client.Counter({
  name: 'payment_webhooks_total',
  help: 'Payment webhooks by result',
  labelNames: ['gateway', 'result'],
  registers: [registry],
});
export const paymentAnomalies = new client.Counter({
  name: 'payment_anomalies_total',
  help: 'Payments that need attention: unknown_order, unknown_payment, mismatch, dispute. Alert when > 0.',
  labelNames: ['kind'],
  registers: [registry],
});
export const jobsTotal = new client.Counter({
  name: 'jobs_total',
  help: 'Jobs processed by kind and outcome',
  labelNames: ['kind', 'outcome'],
  registers: [registry],
});
export const queueDepth = new client.Gauge({
  name: 'queue_depth',
  help: 'Queued jobs by kind',
  labelNames: ['kind'],
  registers: [registry],
});
export const queueOldestSeconds = new client.Gauge({
  name: 'queue_oldest_job_seconds',
  help: 'Age of the oldest queued job by kind',
  labelNames: ['kind'],
  registers: [registry],
});
export const deadJobs = new client.Gauge({
  name: 'queue_dead_jobs',
  help: 'Dead-lettered jobs by kind',
  labelNames: ['kind'],
  registers: [registry],
});
