import { join } from 'node:path';
import { ClickHouseContainer } from '@testcontainers/clickhouse';
import type { StartedClickHouseContainer } from '@testcontainers/clickhouse';
import { createClickHouse, runMigrations } from '@tracepulse/clickhouse-client';
import type { ClickHouseClient } from '@tracepulse/clickhouse-client';
import type { ClickHouseEnv } from '@tracepulse/configuration';

export const CLICKHOUSE_IMAGE = 'clickhouse/clickhouse-server:26.8-alpine';
export const MIGRATIONS_DIR = join(__dirname, '../../infrastructure/clickhouse/migrations');

export interface ClickHouseHarness {
  container: StartedClickHouseContainer;
  env: ClickHouseEnv;
  client: ClickHouseClient;
  stop(): Promise<void>;
}

/** Start a real ClickHouse server and apply the repository migrations. */
export async function startClickHouse(database = 'tracepulse_test'): Promise<ClickHouseHarness> {
  const container = await new ClickHouseContainer(CLICKHOUSE_IMAGE)
    .withUsername('tracepulse')
    .withPassword('tracepulse')
    .start();
  const env: ClickHouseEnv = {
    CLICKHOUSE_URL: container.getHttpUrl(),
    CLICKHOUSE_DATABASE: database,
    CLICKHOUSE_USER: 'tracepulse',
    CLICKHOUSE_PASSWORD: 'tracepulse',
    CLICKHOUSE_REQUEST_TIMEOUT_MS: 30_000,
  };
  const adminClient = createClickHouse(env, { database: null });
  const client = createClickHouse(env);
  await runMigrations({ adminClient, client, database, dir: MIGRATIONS_DIR, variables: {} });
  await adminClient.close();
  return {
    container,
    env,
    client,
    async stop() {
      await client.close();
      await container.stop();
    },
  };
}

export async function queryRows<T>(
  client: ClickHouseClient,
  query: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const result = await client.query({ query, query_params: params, format: 'JSONEachRow' });
  return result.json<T>();
}
