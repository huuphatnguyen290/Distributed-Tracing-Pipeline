import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertIdentifier } from '../src/client.js';
import { loadMigrations, splitStatements, substitute } from '../src/migrate.js';

const MIGRATIONS = join(__dirname, '../../../infrastructure/clickhouse/migrations');

describe('substitute', () => {
  it('uses variables, then defaults', () => {
    expect(substitute('TTL ${A:-7} DAY, ${B:-30}', { A: '3' })).toBe('TTL 3 DAY, 30');
  });

  it('rejects non-integer values so variables cannot inject SQL', () => {
    expect(() => substitute('${A:-7}', { A: '1; DROP TABLE x' })).toThrow(/must be an integer/);
  });

  it('fails when a variable has no value and no default', () => {
    expect(() => substitute('${MISSING}', {})).toThrow(/not set/);
  });
});

describe('splitStatements', () => {
  it('splits on terminating semicolons and drops comments', () => {
    const sql = '-- header\nCREATE TABLE a (x UInt8);\n\n-- second\nCREATE VIEW b AS SELECT 1;\n';
    expect(splitStatements(sql)).toEqual(['CREATE TABLE a (x UInt8)', 'CREATE VIEW b AS SELECT 1']);
  });

  it('keeps semicolons inside a line', () => {
    expect(splitStatements("SELECT 'a;b' AS x;")).toEqual(["SELECT 'a;b' AS x"]);
  });
});

describe('loadMigrations', () => {
  it('loads the repository migrations in order with defaults applied', () => {
    const migrations = loadMigrations(MIGRATIONS, {});
    expect(migrations.map((m) => m.version)).toEqual([...migrations.map((m) => m.version)].sort());
    expect(migrations[0]?.name).toBe('0001_trace_spans');
    const ddl = migrations.flatMap((m) => m.statements).join('\n');
    expect(ddl).toContain('INTERVAL 7 DAY');
    expect(ddl).not.toContain('${');
  });

  it('applies TTL overrides', () => {
    const ddl = loadMigrations(MIGRATIONS, { RAW_SPAN_TTL_DAYS: '2' })[0]!.statements.join('\n');
    expect(ddl).toContain('INTERVAL 2 DAY');
  });
});

describe('assertIdentifier', () => {
  it('accepts plain identifiers only', () => {
    expect(assertIdentifier('tracepulse')).toBe('tracepulse');
    expect(() => assertIdentifier('x; DROP')).toThrow();
  });
});
