import { buildServer } from './server';
import { config, getPool, migrate, logger, closePool } from '@inv/core';

process.env.SERVICE_NAME ??= 'api';
if (config.runMigrations) await migrate(getPool(), (m) => logger.info(m));
const app = await buildServer();
await app.listen({ port: config.apiPort, host: config.apiHost });

let stopWorker: (() => Promise<void>) | null = null;
if (config.workerInProcess) {
  // Single-service hosting only (Render free tier). Production runs apps/worker as its own service.
  const { startWorker } = await import('@inv/worker');
  stopWorker = await startWorker({ concurrency: config.workerConcurrency, pdfThreads: config.pdfThreads });
  logger.info('worker loops started in-process');
}

async function shutdown(sig: string) {
  logger.info({ sig }, 'shutting down');
  await app.close();
  if (stopWorker) await stopWorker();
  await closePool();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
