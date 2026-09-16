import { join } from 'node:path';
import { z } from 'zod';
import { booleanFlag, clickhouseEnvSchema, logLevel, port } from '@tracepulse/configuration';

const serviceMap = z
  .string()
  .default(
    'api-gateway=http://localhost:3000,order-service=http://localhost:3001,inventory-service=http://localhost:3002,payment-service=http://localhost:3003',
  )
  .transform((value, ctx) => {
    const entries = value
      .split(',')
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => pair.split('='));
    if (entries.some((e) => e.length !== 2 || !/^https?:\/\//.test(e[1]!))) {
      ctx.addIssue({ code: 'custom', message: 'expected name=url pairs separated by commas' });
      return z.NEVER;
    }
    return Object.fromEntries(entries) as Record<string, string>;
  });

export const apiEnvSchema = clickhouseEnvSchema.extend({
  HOST: z.string().default('0.0.0.0'),
  PORT: port(4000),
  LOG_LEVEL: logLevel,
  /** Bearer token required on /api when set. Unset = open (local only). */
  API_TOKEN: z.string().min(16).optional(),
  /** Forwarded to service admin APIs and the SLO engine. */
  ADMIN_TOKEN: z.string().min(16).optional(),
  /** Fault injection and traffic generation through the API; off unless explicitly enabled. */
  DEMO_CONTROLS_ENABLED: booleanFlag(false),
  SERVICE_ADMIN_URLS: serviceMap,
  GATEWAY_URL: z.string().url().default('http://localhost:3000'),
  SLO_ENGINE_URL: z.string().url().default('http://localhost:4200'),
  SPAN_CONSUMER_URLS: z.string().default('http://localhost:4100'),
  SPAN_CONSUMER_DISCOVERY: z.string().optional(),
  ALERT_SERVICE_URL: z.string().url().default('http://localhost:4300'),
  COLLECTOR_METRICS_URL: z.string().url().default('http://localhost:8888/metrics'),
  BENCHMARK_RESULTS_DIR: z.string().default(join(__dirname, '../../../benchmarks/results')),
  PIPELINE_SAMPLE_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  QUERY_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(60).default(15),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;
