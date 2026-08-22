import type pinoFactory from 'pino';
import type { Logger, LoggerOptions } from 'pino';

export type { Logger } from 'pino';

/**
 * Paths that must never reach log output. Request bodies are not logged at all,
 * but headers are, so credentials are redacted defensively.
 */
export const REDACTED_LOG_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-admin-token"]',
  'headers.authorization',
  'headers.cookie',
  '*.password',
  '*.token',
  '*.cardNumber',
  '*.cvv',
];

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  pretty?: boolean;
  base?: Record<string, unknown>;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  // Required lazily so OpenTelemetry (started first in each service) can patch
  // pino and inject trace_id/span_id into log lines.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pino = require('pino') as typeof pinoFactory;
  const config: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: options.service, ...options.base },
    redact: { paths: REDACTED_LOG_PATHS, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
  };
  return pino(config);
}
