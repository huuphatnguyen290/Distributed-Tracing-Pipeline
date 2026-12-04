import { telemetry } from './instrumentation.js';
import { z } from 'zod';
import { loadEnv, port, serviceEnvSchema } from '@tracepulse/configuration';
import { applyBaseline, baselineEnvSchema, runService } from '@tracepulse/service-runtime';
import { buildOrderApp } from './app.js';
import { tracedStep } from './tracing.js';

const env = loadEnv(
  serviceEnvSchema.extend(baselineEnvSchema.shape).extend({
    PORT: port(3001),
    INVENTORY_SERVICE_URL: z.string().url().default('http://localhost:3002'),
    PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:3003'),
    INVENTORY_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
    INVENTORY_RETRY_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
    PAYMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(2500),
    PAYMENT_RETRY_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
    RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).default(50),
    RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).default(400),
  }),
);

const retry = { baseDelayMs: env.RETRY_BASE_DELAY_MS, maxDelayMs: env.RETRY_MAX_DELAY_MS };
const { service } = buildOrderApp({
  service: {
    version: env.SERVICE_VERSION,
    environment: env.DEPLOYMENT_ENVIRONMENT,
    logLevel: env.LOG_LEVEL,
    adminToken: env.ADMIN_TOKEN,
  },
  inventoryUrl: env.INVENTORY_SERVICE_URL,
  paymentUrl: env.PAYMENT_SERVICE_URL,
  inventoryPolicy: {
    timeoutMs: env.INVENTORY_TIMEOUT_MS,
    attempts: env.INVENTORY_RETRY_ATTEMPTS,
    ...retry,
  },
  paymentPolicy: {
    timeoutMs: env.PAYMENT_TIMEOUT_MS,
    attempts: env.PAYMENT_RETRY_ATTEMPTS,
    ...retry,
  },
  step: tracedStep,
});

applyBaseline(service.faults, env, '/orders');
service.onShutdown(() => telemetry.shutdown());
runService(service, env.PORT, env.HOST).catch((error: unknown) => {
  service.logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
