import { performance } from 'node:perf_hooks';
import {
  createClickHouse,
  dependencyGraph,
  getTraceSpans,
  insertSpans,
  redTotals,
  runMigrations,
  searchTraces,
  sloWindowCountsRaw,
  sloWindowCountsRollup,
} from '@tracepulse/clickhouse-client';
import type { ClickHouseClient } from '@tracepulse/clickhouse-client';
import { clickhouseEnvSchema, loadEnv } from '@tracepulse/configuration';
import { millisToDateTime64, nanosToDateTime64 } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import { docker, metric, summaryStats } from './operations.js';
import type { Artifacts } from './operations.js';
import { traceId } from './workload.js';

export async function withBenchmarkDatabase<T>(
  prefix: string,
  run: (client: ClickHouseClient, database: string) => Promise<T>,
): Promise<T> {
  const env = loadEnv(clickhouseEnvSchema);
  const database = `tracepulse_bench_${prefix}`;
  if (!/^tracepulse_bench_[a-f0-9]{16}$/.test(database))
    throw new Error('invalid benchmark database name');
  const admin = createClickHouse(env, { database: null });
  const client = createClickHouse(env, { database });
  let created = false;
  try {
    await admin.command({ query: `CREATE DATABASE ${database}` });
    created = true;
    await runMigrations({
      adminClient: admin,
      client,
      database,
      dir: 'infrastructure/clickhouse/migrations',
    });
    return await run(client, database);
  } finally {
    await client.close();
    try {
      if (created) await admin.command({ query: `DROP DATABASE ${database} SYNC` });
    } finally {
      await admin.close();
    }
  }
}

function span(prefix: string, index: number, at: number): SpanRecord {
  const trace = Math.floor(index / 3) + 1;
  const part = index % 3;
  const isError = trace % 20 === 0;
  const start = BigInt(at + (trace % 3_400_000)) * 1_000_000n + BigInt(part * 1000);
  const duration = BigInt(50 + (trace % 180)) * 1_000_000n - BigInt(part * 1000);
  const name = part < 2 ? 'benchmark-gateway' : 'benchmark-payment';
  const parent = part ? part.toString(16).padStart(16, '0') : '';
  return {
    trace_id: traceId(prefix, trace),
    span_id: (part + 1).toString(16).padStart(16, '0'),
    parent_span_id: parent,
    trace_state: '',
    service_name: name,
    service_version: 'benchmark',
    deployment_environment: 'benchmark',
    service_instance_id: 'benchmark',
    scope_name: 'tracepulse.synthetic',
    scope_version: '',
    span_name: part < 2 ? 'POST /api/checkout' : 'POST /payments',
    span_kind: part === 1 ? 'CLIENT' : 'SERVER',
    start_time: nanosToDateTime64(start),
    end_time: nanosToDateTime64(start + duration),
    duration_ns: duration.toString(),
    status_code: isError ? 'ERROR' : 'UNSET',
    status_message: '',
    http_method: 'POST',
    http_route: part < 2 ? '/api/checkout' : '/payments',
    http_status_code: isError ? 503 : 201,
    error_type: '',
    peer_service: part === 1 ? 'benchmark-payment' : '',
    attributes: {},
    resource_attributes: { 'service.name': name },
    event_times: [],
    event_names: [],
    event_attributes: [],
    link_trace_ids: [],
    link_span_ids: [],
    link_attributes: [],
    ingested_at: millisToDateTime64(Date.now()),
  };
}

async function size(client: ClickHouseClient, database: string) {
  const response = await client.query({
    query:
      'SELECT table, sum(rows) AS rows, sum(bytes_on_disk) AS bytes FROM system.parts WHERE active AND database = {database:String} GROUP BY table',
    query_params: { database },
    format: 'JSONEachRow',
  });
  return response.json<{ table: string; rows: string; bytes: string }>();
}

async function clickHouseCpuMemory() {
  try {
    const project = process.env.COMPOSE_PROJECT_NAME || 'tracepulse-benchmark';
    const output = await docker([
      'ps',
      '-q',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      'label=com.docker.compose.service=clickhouse',
    ]);
    if (!output) return null;
    return JSON.parse(await docker(['stats', '--no-stream', '--format', '{{json .}}', output])) as {
      CPUPerc: string;
      MemUsage: string;
    };
  } catch {
    return null;
  }
}

export async function insertionBenchmark(
  artifacts: Artifacts,
  prefix: string,
  rows: number,
  batches: number[],
) {
  const log = artifacts.log('inserts.jsonl');
  const cases = [];
  try {
    for (const [index, batch] of batches.entries()) {
      const casePrefix = prefix.slice(0, 14) + index.toString(16).padStart(2, '0');
      cases.push(
        await withBenchmarkDatabase(casePrefix, async (client, database) => {
          const latencies: number[] = [];
          const resources: Awaited<ReturnType<typeof clickHouseCpuMemory>>[] = [];
          const at = Date.now() - 3_600_000;
          let nextSample = 0;
          let pending: Promise<void> | undefined;
          const start = performance.now();
          for (let offset = 0; offset < rows; offset += batch) {
            const values = Array.from({ length: Math.min(batch, rows - offset) }, (_, i) =>
              span(prefix, offset + i, at),
            );
            if (performance.now() >= nextSample) {
              nextSample = performance.now() + 5000;
              pending = clickHouseCpuMemory().then((sample) => {
                resources.push(sample);
              });
            }
            const before = performance.now();
            await insertSpans(client, values);
            const elapsedMs = performance.now() - before;
            latencies.push(elapsedMs);
            log.append({ batch, offset, rows: values.length, elapsedMs });
          }
          const elapsedMs = performance.now() - start;
          await pending;
          return {
            batch,
            rows,
            elapsedMs,
            rowsPerSecond: (rows * 1000) / elapsedMs,
            latencyMs: summaryStats(latencies),
            storage: await size(client, database),
            resources,
          };
        }),
      );
    }
    await artifacts.save('cases.json', cases);
    await artifacts.publish({
      benchmark: 'C',
      title: 'ClickHouse synchronous inserts',
      config: { rows, batches, source: 'synthetic rows' },
      summary: cases.flatMap((c) => [
        metric(`batch-${c.batch}-rate`, `Batch ${c.batch} rows per second`, c.rowsPerSecond),
        metric(
          `batch-${c.batch}-p95`,
          `Batch ${c.batch} p95 insert latency`,
          c.latencyMs.p95,
          'ms',
        ),
      ]),
      notes: [
        'Each case uses freshly migrated tables. Rates include row creation; insert latency times the synchronous call only. Storage and resource samples are in the raw cases.',
      ],
    });
  } finally {
    await log.close();
  }
}

export async function queryBenchmark(
  artifacts: Artifacts,
  prefix: string,
  sizes: number[],
  repeats: number,
  clearCaches: boolean,
) {
  const log = artifacts.log('queries.jsonl');
  async function measure(name: string, cache: string, rows: number, query: () => Promise<unknown>) {
    const start = performance.now();
    const result = await query();
    const latencyMs = performance.now() - start;
    log.append({ rows, name, cache, latencyMs, result });
    return latencyMs;
  }
  const cases = [];
  try {
    for (const [index, rows] of sizes.entries()) {
      const casePrefix = prefix.slice(0, 14) + index.toString(16).padStart(2, '0');
      cases.push(
        await withBenchmarkDatabase(casePrefix, async (client) => {
          const to = new Date(Math.floor(Date.now() / 10_000) * 10_000);
          const from = new Date(to.getTime() - 3_600_000);
          const range = { from, to };
          const service = 'benchmark-gateway';
          const params = {
            start: millisToDateTime64(from.getTime()),
            end: millisToDateTime64(to.getTime()),
            service,
          };
          for (let offset = 0; offset < rows; offset += 10_000) {
            await insertSpans(
              client,
              Array.from({ length: Math.min(10_000, rows - offset) }, (_, i) =>
                span(prefix, offset + i, from.getTime()),
              ),
            );
          }
          const raw = async (sql: string) =>
            (
              await client.query({
                query: `SELECT ${sql} FROM (
            SELECT duration_ns FROM trace_spans
            WHERE start_time >= {start:DateTime64(3)} AND start_time < {end:DateTime64(3)}
              AND service_name = {service:String} AND span_kind = 'SERVER'
            LIMIT 1 BY trace_id, span_id
          )`,
                query_params: params,
                format: 'JSONEachRow',
              })
            ).json();
          const slo = { service, route: '/api/checkout' };
          const lookup = traceId(prefix, Math.max(1, Math.floor(rows / 6)));
          const queries = {
            traceLookup: () => getTraceSpans(client, lookup),
            errorTraceSearch: () => searchTraces(client, { range, status: 'error' }),
            requestCountRawSpans: () => raw('count() AS requests'),
            requestCountAndPercentiles: () => redTotals(client, { range, service }),
            latencyPercentilesRawSpans: () =>
              raw('quantilesExact(0.95, 0.99)(duration_ns) AS quantiles'),
            dependencies: () => dependencyGraph(client, range),
            sloRaw: () => sloWindowCountsRaw(client, slo, [3_600_000], to),
            sloRollup: () => sloWindowCountsRollup(client, slo, [3_600_000], to),
          };
          const latencies = [];
          for (const [name, query] of Object.entries(queries)) {
            if (clearCaches) {
              for (const cache of ['MARK CACHE', 'UNCOMPRESSED CACHE', 'FILESYSTEM CACHE'])
                await client.command({ query: `SYSTEM DROP ${cache}` });
            }
            const firstMs = await measure(
              name,
              clearCaches ? 'clickhouse-caches-cleared' : 'first-run',
              rows,
              query,
            );
            const warm = [];
            for (let i = 0; i < repeats; i++) warm.push(await measure(name, 'warm', rows, query));
            latencies.push({ name, firstMs, warm: summaryStats(warm) });
          }
          return { rows, latencies };
        }),
      );
    }
    await artifacts.save('cases.json', cases);
    const p95 = cases.flatMap((c) => c.latencies.map((row) => row.warm.p95 ?? 0));
    await artifacts.publish({
      benchmark: 'D',
      title: 'ClickHouse analytical queries',
      config: { sizes, repeats, clearCaches, source: 'synthetic rows' },
      summary: [
        metric('queryP95Ms', 'Slowest warm query p95 across cases', Math.max(...p95), 'ms'),
        metric('largestDataset', 'Largest dataset', Math.max(...sizes), 'spans'),
      ],
      notes: [
        'Cache-cleared tests flush ClickHouse caches only; operating-system caches can remain warm. First-run timings do not imply a cold cache.',
      ],
    });
  } finally {
    await log.close();
  }
}
