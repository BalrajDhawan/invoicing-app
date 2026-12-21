import { config, getPool, migrate, logger, closePool } from '@inv/core';
import { startWorker } from './index';

process.env.SERVICE_NAME ??= 'worker';
await migrate(getPool(), (m) => logger.info(m));
const stop = await startWorker({ concurrency: config.workerConcurrency, pdfThreads: config.pdfThreads });

async function shutdown(sig: string) {
  logger.info({ sig }, 'worker shutting down');
  await stop();
  await closePool();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
