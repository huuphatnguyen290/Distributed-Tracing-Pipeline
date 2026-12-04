import { z } from 'zod';
import { booleanFlag, csvList, logLevel, port } from './env.js';

/** Settings every HTTP service shares. */
export const serviceEnvSchema = z.object({
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: logLevel,
  DEPLOYMENT_ENVIRONMENT: z.string().default('local'),
  SERVICE_VERSION: z.string().default('0.1.0'),
  /** Shared secret for fault-injection and other admin endpoints. Unset disables them. */
  ADMIN_TOKEN: z.string().min(16).optional(),
});

export const telemetryEnvSchema = z.object({
  OTEL_ENABLED: booleanFlag(true),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().default('http://localhost:4318'),
  /** always_on | always_off | traceidratio | parentbased_always_on | parentbased_traceidratio */
  OTEL_TRACES_SAMPLER: z
    .enum([
      'always_on',
      'always_off',
      'traceidratio',
      'parentbased_always_on',
      'parentbased_always_off',
      'parentbased_traceidratio',
    ])
    .default('parentbased_always_on'),
  OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).default(1),
  OTEL_BSP_MAX_QUEUE_SIZE: z.coerce.number().int().positive().default(8192),
  OTEL_BSP_MAX_EXPORT_BATCH_SIZE: z.coerce.number().int().positive().default(512),
  OTEL_BSP_SCHEDULE_DELAY: z.coerce.number().int().positive().default(500),
  OTEL_BSP_EXPORT_TIMEOUT: z.coerce.number().int().positive().default(10_000),
  /** Test-only: append every ended span ID to this file before export, for loss reconciliation. */
  SPAN_AUDIT_FILE: z.string().optional(),
});

export const kafkaEnvSchema = z.object({
  KAFKA_BROKERS: csvList('localhost:9094'),
  KAFKA_CLIENT_ID: z.string().default('tracepulse'),
  KAFKA_TRACES_TOPIC: z.string().default('telemetry.traces.raw'),
  KAFKA_DLQ_TOPIC: z.string().default('telemetry.traces.dlq'),
  KAFKA_ALERTS_TOPIC: z.string().default('observability.alerts'),
});

export const clickhouseEnvSchema = z.object({
  CLICKHOUSE_URL: z.string().url().default('http://localhost:8123'),
  CLICKHOUSE_DATABASE: z.string().default('tracepulse'),
  CLICKHOUSE_USER: z.string().default('tracepulse'),
  CLICKHOUSE_PASSWORD: z.string().default('tracepulse'),
  CLICKHOUSE_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
});

export { port };

export type ServiceEnv = z.infer<typeof serviceEnvSchema>;
export type TelemetryEnv = z.infer<typeof telemetryEnvSchema>;
export type KafkaEnv = z.infer<typeof kafkaEnvSchema>;
export type ClickHouseEnv = z.infer<typeof clickhouseEnvSchema>;
