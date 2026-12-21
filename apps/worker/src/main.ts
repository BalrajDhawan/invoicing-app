import { createServer } from 'node:http';
import { config, getPool, migrate, logger, closePool, registry } from '@inv/core';
import { startWorker } from './index';

process.env.SERVICE_NAME ??= 'worker';
if (config.runMigrations) await migrate(getPool(), (m) => logger.info(m));
const stop = await startWorker({ concurrency: config.workerConcurrency, pdfThreads: config.pdfThreads });

// Worker metrics (PDF render time, created -> stored latency, job outcomes) for Prometheus scraping.
const metricsPort = Number(process.env.WORKER_METRICS_PORT ?? 9464);
const metricsServer = createServer(async (req, res) => {
  if (req.url === '/metrics') {
    res.setHeader('content-type', registry.contentType);
    res.end(await registry.metrics());
  } else if (req.url === '/health') {
    res.end('ok');
  } else {
    res.statusCode = 404;
    res.end();
  }
}).listen(metricsPort, () => logger.info({ metricsPort }, 'worker metrics listening'));

async function shutdown(sig: string) {
  logger.info({ sig }, 'worker shutting down');
  metricsServer.close();
  await stop();
  await closePool();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
