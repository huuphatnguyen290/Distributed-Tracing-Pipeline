import { z } from 'zod';
import { clickhouseEnvSchema, kafkaEnvSchema, logLevel, port } from '@tracepulse/configuration';

const optionalUrl = z.string().url().optional();

export const alertEnvSchema = kafkaEnvSchema.extend(clickhouseEnvSchema.shape).extend({
  HOST: z.string().default('0.0.0.0'),
  PORT: port(4300),
  LOG_LEVEL: logLevel,
  KAFKA_ALERT_CONSUMER_GROUP: z.string().default('tracepulse-alert-service'),
  /** Local webhook receiver; always available in the development stack. */
  ALERT_WEBHOOK_URL: optionalUrl,
  DISCORD_WEBHOOK_URL: optionalUrl,
  PAGERDUTY_ROUTING_KEY: z.string().min(1).optional(),
  PAGERDUTY_EVENTS_URL: z.string().url().default('https://events.pagerduty.com/v2/enqueue'),
  ALERTMANAGER_URL: optionalUrl,
  CONSOLE_NOTIFICATIONS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  DELIVERY_RETRY_BASE_MS: z.coerce.number().int().positive().default(500),
  DELIVERY_RETRY_MAX_MS: z.coerce.number().int().positive().default(30_000),
});

export type AlertEnv = z.infer<typeof alertEnvSchema>;
