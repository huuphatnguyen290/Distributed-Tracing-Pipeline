import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClickHouseClient } from '@clickhouse/client';
import { assertIdentifier } from './client.js';

export interface Migration {
  version: string;
  name: string;
  checksum: string;
  statements: string[];
}

/**
 * Substitute `${NAME:-default}` placeholders (used for TTLs) from the given
 * variables. Values are restricted to plain integers so a variable can never
 * inject SQL.
 */
export function substitute(sql: string, variables: Record<string, string | undefined>): string {
  return sql.replace(
    /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g,
    (_match, name: string, fallback?: string) => {
      const value = variables[name] ?? fallback;
      if (value === undefined) throw new Error(`migration variable ${name} is not set`);
      if (!/^\d+$/.test(value))
        throw new Error(`migration variable ${name} must be an integer, got "${value}"`);
      return value;
    },
  );
}

/** Split a script into statements on `;` at end of line, ignoring `--` comments. */
export function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadMigrations(
  dir: string,
  variables: Record<string, string | undefined> = {},
): Migration[] {
  return readdirSync(dir)
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
    .map((file) => {
      const raw = readFileSync(join(dir, file), 'utf8');
      const sql = substitute(raw, variables);
      return {
        version: file.slice(0, 4),
        name: file.replace(/\.sql$/, ''),
        checksum: createHash('sha256').update(raw).digest('hex').slice(0, 16),
        statements: splitStatements(sql),
      };
    });
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Apply pending migrations in order. `adminClient` must not have a default
 * database (it creates it); `client` is bound to the target database.
 */
export async function runMigrations(options: {
  adminClient: ClickHouseClient;
  client: ClickHouseClient;
  database: string;
  dir: string;
  variables?: Record<string, string | undefined>;
  log?: (message: string) => void;
}): Promise<MigrationResult> {
  const database = assertIdentifier(options.database);
  const log = options.log ?? (() => {});
  await options.adminClient.command({ query: `CREATE DATABASE IF NOT EXISTS ${database}` });
  await options.client.command({
    query: `CREATE TABLE IF NOT EXISTS schema_migrations
      (version String, name String, checksum String, applied_at DateTime64(3, 'UTC') DEFAULT now64(3))
      ENGINE = ReplacingMergeTree ORDER BY version`,
  });

  const appliedRows = await options.client
    .query({
      query: 'SELECT version, checksum FROM schema_migrations FINAL',
      format: 'JSONEachRow',
    })
    .then((r) => r.json<{ version: string; checksum: string }>());
  const applied = new Map(appliedRows.map((r) => [r.version, r.checksum]));

  const result: MigrationResult = { applied: [], skipped: [] };
  for (const migration of loadMigrations(options.dir, options.variables ?? process.env)) {
    const previous = applied.get(migration.version);
    if (previous) {
      if (previous !== migration.checksum) {
        log(
          `warning: ${migration.name} changed after it was applied (checksum ${previous} -> ${migration.checksum})`,
        );
      }
      result.skipped.push(migration.name);
      continue;
    }
    for (const statement of migration.statements) {
      await options.client.command({ query: statement });
    }
    await options.client.insert({
      table: 'schema_migrations',
      values: [{ version: migration.version, name: migration.name, checksum: migration.checksum }],
      format: 'JSONEachRow',
    });
    log(`applied ${migration.name}`);
    result.applied.push(migration.name);
  }
  return result;
}
