import { join } from 'node:path';
import { z } from 'zod';
import { clickhouseEnvSchema, kafkaEnvSchema, logLevel, port } from '@tracepulse/configuration';

export const engineEnvSchema = kafkaEnvSchema.extend(clickhouseEnvSchema.shape).extend({
  HOST: z.string().default('0.0.0.0'),
  PORT: port(4200),
  LOG_LEVEL: logLevel,
  SLO_CONFIG_PATH: z.string().default(join(__dirname, '../../../configs/slo-rules.yaml')),
  /** Required for the acknowledge endpoint; unset disables it. */
  ADMIN_TOKEN: z.string().min(16).optional(),
  /** Windows up to this length read raw request facts; longer ones use the 10 s rollup. */
  RAW_WINDOW_MAX_MS: z.coerce.number().int().positive().default(3_600_000),
  /** Long windows change slowly: reuse their counts for this long. */
  LONG_WINDOW_CACHE_MS: z.coerce.number().int().min(0).default(30_000),
  /** Base URL used in notification links. */
  DASHBOARD_URL: z.string().url().default('http://localhost:5173'),
});

export type EngineEnv = z.infer<typeof engineEnvSchema>;
