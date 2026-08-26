import { z } from 'zod';
import { clickhouseEnvSchema, kafkaEnvSchema, logLevel, port } from '@tracepulse/configuration';

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const consumerEnvSchema = kafkaEnvSchema.extend(clickhouseEnvSchema.shape).extend({
  HOST: z.string().default('0.0.0.0'),
  PORT: port(4100),
  LOG_LEVEL: logLevel,
  DEPLOYMENT_ENVIRONMENT: z.string().default('local'),
  KAFKA_CONSUMER_GROUP: z.string().default('tracepulse-span-consumer'),
  /** Where a new consumer group starts when it has no committed offset. */
  KAFKA_START_FROM: z.enum(['earliest', 'latest']).default('earliest'),
  CONSUMER_BATCH_SIZE: positiveInt(2000),
  CONSUMER_MAX_BATCH_WAIT_MS: positiveInt(1000),
  CONSUMER_MAX_CONCURRENT_INSERTS: positiveInt(2),
  CONSUMER_MAX_BUFFERED_SPANS: positiveInt(20_000),
  CONSUMER_RETRY_BASE_DELAY_MS: positiveInt(200),
  CONSUMER_RETRY_MAX_DELAY_MS: positiveInt(10_000),
  CONSUMER_DEGRADED_AFTER_ATTEMPTS: positiveInt(5),
  CONSUMER_SHUTDOWN_TIMEOUT_MS: positiveInt(10_000),
  CONSUMER_LAG_INTERVAL_MS: positiveInt(5_000),
});

export type ConsumerEnv = z.infer<typeof consumerEnvSchema>;
