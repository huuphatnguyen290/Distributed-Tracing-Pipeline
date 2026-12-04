import { telemetry } from './instrumentation.js';
import { z } from 'zod';
import { loadEnv, port, serviceEnvSchema } from '@tracepulse/configuration';
import { applyBaseline, baselineEnvSchema, runService } from '@tracepulse/service-runtime';
import { buildGatewayApp } from './app.js';

const env = loadEnv(
  serviceEnvSchema.extend(baselineEnvSchema.shape).extend({
    PORT: port(3000),
    ORDER_SERVICE_URL: z.string().url().default('http://localhost:3001'),
    ORDER_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  }),
);

const service = buildGatewayApp({
  service: {
    version: env.SERVICE_VERSION,
    environment: env.DEPLOYMENT_ENVIRONMENT,
    logLevel: env.LOG_LEVEL,
    adminToken: env.ADMIN_TOKEN,
  },
  orderServiceUrl: env.ORDER_SERVICE_URL,
  orderTimeoutMs: env.ORDER_TIMEOUT_MS,
});

applyBaseline(service.faults, env, '/api');
service.onShutdown(() => telemetry.shutdown());
runService(service, env.PORT, env.HOST).catch((error: unknown) => {
  service.logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
