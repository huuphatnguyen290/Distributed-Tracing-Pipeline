import { createClient } from '@clickhouse/client';
import type { ClickHouseClient, ClickHouseSettings } from '@clickhouse/client';
import type { ClickHouseEnv } from '@tracepulse/configuration';

export type { ClickHouseClient } from '@clickhouse/client';

export interface ClickHouseOptions {
  /** Omit to connect without selecting a database (used to create it). */
  database?: string | null;
  /** Server-side cap for every query issued through this client. */
  maxExecutionTimeSeconds?: number;
  settings?: ClickHouseSettings;
}

export function createClickHouse(
  env: ClickHouseEnv,
  options: ClickHouseOptions = {},
): ClickHouseClient {
  return createClient({
    url: env.CLICKHOUSE_URL,
    username: env.CLICKHOUSE_USER,
    password: env.CLICKHOUSE_PASSWORD,
    ...(options.database !== null && { database: options.database ?? env.CLICKHOUSE_DATABASE }),
    request_timeout: env.CLICKHOUSE_REQUEST_TIMEOUT_MS,
    application: 'tracepulse',
    clickhouse_settings: {
      ...(options.maxExecutionTimeSeconds && {
        max_execution_time: options.maxExecutionTimeSeconds,
      }),
      ...options.settings,
    },
  });
}

/** Database and table identifiers cannot be bound as parameters; validate them instead. */
export function assertIdentifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) throw new Error(`invalid identifier: ${name}`);
  return name;
}
