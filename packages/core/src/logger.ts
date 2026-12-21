import pino from 'pino';
import { config } from './config';

export const logger = pino({
  level: config.logLevel,
  base: { svc: process.env.SERVICE_NAME ?? 'app' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
