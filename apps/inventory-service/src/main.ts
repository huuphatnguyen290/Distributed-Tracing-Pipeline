import { telemetry } from './instrumentation.js';
import { z } from 'zod';
import { loadEnv, port, serviceEnvSchema } from '@tracepulse/configuration';
import { applyBaseline, baselineEnvSchema, runService } from '@tracepulse/service-runtime';
import { buildInventoryApp } from './app.js';

const env = loadEnv(
  serviceEnvSchema.extend(baselineEnvSchema.shape).extend({
    PORT: port(3002),
    DB_LATENCY_MS: z.coerce.number().int().min(0).default(8),
    DB_LATENCY_JITTER_MS: z.coerce.number().int().min(0).default(4),
    SHORTAGE_RATE: z.coerce.number().min(0).max(1).default(0),
    RESERVATION_TTL_MS: z.coerce.number().int().positive().default(60_000),
    RESTOCK_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
    LIMITED_RESTOCK_UNITS: z.coerce.number().int().min(0).default(3),
  }),
);

const { service } = buildInventoryApp({
  service: {
    version: env.SERVICE_VERSION,
    environment: env.DEPLOYMENT_ENVIRONMENT,
    logLevel: env.LOG_LEVEL,
    adminToken: env.ADMIN_TOKEN,
  },
  store: {
    reservationTtlMs: env.RESERVATION_TTL_MS,
    restockIntervalMs: env.RESTOCK_INTERVAL_MS,
    limitedRestockUnits: env.LIMITED_RESTOCK_UNITS,
    maxReservations: 100_000,
  },
  dbLatencyMs: env.DB_LATENCY_MS,
  dbLatencyJitterMs: env.DB_LATENCY_JITTER_MS,
  shortageRate: env.SHORTAGE_RATE,
});

applyBaseline(service.faults, env, '/inventory');
service.onShutdown(() => telemetry.shutdown());
runService(service, env.PORT, env.HOST).catch((error: unknown) => {
  service.logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
