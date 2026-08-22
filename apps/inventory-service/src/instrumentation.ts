// Loaded before anything else in main.ts so OpenTelemetry can patch http,
// undici, Fastify and pino before those modules are first required.
import { startTelemetry } from '@tracepulse/telemetry';

export const telemetry = startTelemetry({
  serviceName: 'inventory-service',
  serviceVersion: process.env.SERVICE_VERSION ?? '0.1.0',
  environment: process.env.DEPLOYMENT_ENVIRONMENT ?? 'local',
});
