import { join } from 'node:path';
import { createClickHouse, runMigrations } from '@tracepulse/clickhouse-client';
import { clickhouseEnvSchema, loadEnv } from '@tracepulse/configuration';
import { backoffDelay, errorMessage, sleep } from '@tracepulse/shared';
import { z } from 'zod';

/**
 * One-shot migration job: waits for ClickHouse, applies pending migrations
 * and exits. Run before the consumer starts (docker compose `clickhouse-migrate`).
 */
const env = loadEnv(
  clickhouseEnvSchema.extend({
    MIGRATIONS_DIR: z
      .string()
      .default(join(__dirname, '../../../infrastructure/clickhouse/migrations')),
    MIGRATE_WAIT_ATTEMPTS: z.coerce.number().int().positive().default(30),
  }),
);

async function main(): Promise<void> {
  const adminClient = createClickHouse(env, { database: null });
  const client = createClickHouse(env);
  try {
    for (let attempt = 1; ; attempt++) {
      const result = await adminClient.ping();
      if (result.success) break;
      if (attempt >= env.MIGRATE_WAIT_ATTEMPTS)
        throw new Error('ClickHouse did not become reachable');
      console.log(`waiting for ClickHouse (${errorMessage(result.error)})`);
      await sleep(backoffDelay(attempt, 500, 5_000));
    }
    const result = await runMigrations({
      adminClient,
      client,
      database: env.CLICKHOUSE_DATABASE,
      dir: env.MIGRATIONS_DIR,
      log: (message) => console.log(message),
    });
    console.log(
      `migrations done: ${result.applied.length} applied, ${result.skipped.length} already present`,
    );
  } finally {
    await adminClient.close();
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(`migration failed: ${errorMessage(error)}`);
  process.exit(1);
});
