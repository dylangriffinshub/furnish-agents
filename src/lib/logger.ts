import pino from 'pino';
import { config } from '../config/index.js';

/**
 * Structured logging with correlation ids. Every request/job/run threads a
 * correlation id through `logger.child({ correlationId })`. No console.log in
 * app code — this is the single logging surface.
 */
export const logger = pino({
  level: config.logLevel,
  base: { env: config.env, service: 'furnish-agents' },
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(config.env === 'local'
    ? {
        transport: {
          target: 'pino/file',
          options: { destination: 1 },
        },
      }
    : {}),
});

export type Logger = typeof logger;

let counter = 0;
export function newCorrelationId(prefix = 'run'): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter.toString(36)}`;
}
