import { telemetry } from './instrumentation.js';
import { z } from 'zod';
import { loadEnv, port, serviceEnvSchema } from '@tracepulse/configuration';
import { applyBaseline, baselineEnvSchema, runService } from '@tracepulse/service-runtime';
import { buildPaymentApp } from './app.js';

const env = loadEnv(
  serviceEnvSchema.extend(baselineEnvSchema.shape).extend({
    PORT: port(3003),
    PROVIDER_LATENCY_MS: z.coerce.number().int().min(0).default(45),
    PROVIDER_LATENCY_JITTER_MS: z.coerce.number().int().min(0).default(25),
    PROVIDER_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
    PROVIDER_SLOW_RATE: z.coerce.number().min(0).max(1).default(0),
    PROVIDER_SLOW_LATENCY_MS: z.coerce.number().int().min(0).default(3000),
    PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
    RISK_DECLINE_RATE: z.coerce.number().min(0).max(1).default(0.02),
    MAX_AMOUNT_CENTS: z.coerce.number().int().positive().default(500_000),
  }),
);

const service = buildPaymentApp({
  service: {
    version: env.SERVICE_VERSION,
    environment: env.DEPLOYMENT_ENVIRONMENT,
    logLevel: env.LOG_LEVEL,
    adminToken: env.ADMIN_TOKEN,
  },
  provider: {
    latencyMs: env.PROVIDER_LATENCY_MS,
    latencyJitterMs: env.PROVIDER_LATENCY_JITTER_MS,
    failureRate: env.PROVIDER_FAILURE_RATE,
    slowRate: env.PROVIDER_SLOW_RATE,
    slowLatencyMs: env.PROVIDER_SLOW_LATENCY_MS,
    timeoutMs: env.PROVIDER_TIMEOUT_MS,
    riskDeclineRate: env.RISK_DECLINE_RATE,
    maxAmountCents: env.MAX_AMOUNT_CENTS,
  },
});

applyBaseline(service.faults, env, '/payments');
service.onShutdown(() => telemetry.shutdown());
runService(service, env.PORT, env.HOST).catch((error: unknown) => {
  service.logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
