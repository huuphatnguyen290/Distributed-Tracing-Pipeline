import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createClickHouse } from '@tracepulse/clickhouse-client';
import { clickhouseEnvSchema, loadEnv } from '@tracepulse/configuration';
import {
  apiUrl,
  collectorUrl,
  compose,
  docker,
  gatewayUrl,
  http,
  kafkaCommand,
  metric,
  stopContainer,
  summaryStats,
  waitFor,
} from './operations.js';
import type { Artifacts } from './operations.js';
import { readAudit, reconcile, storedIds } from './reconcile.js';
import { businessSender, runLoad, runPrefix } from './workload.js';
import { syntheticSender } from './synthetic.js';
import type { LoadOptions } from './workload.js';

const services = ['api-gateway', 'order-service', 'inventory-service', 'payment-service'];
const rawTopic = 'telemetry.traces.raw';
const group = 'tracepulse-span-consumer';
type Stack = 'dev' | 'benchmark' | 'chaos';

export interface PipelineOptions {
  load: LoadOptions;
  seed: number;
  warmup: number;
  drain: number;
  sampling: number;
  spansPerTrace: number;
  target: number;
  synthetic: boolean;
  stack: Stack;
  outage: number;
  expectedPartitions?: number;
  expectedConsumers?: number;
}

interface Status {
  totals: Record<string, number | null>;
  collector: { queueSize: number | null; queueCapacity: number | null };
  consumer: {
    lag: number | null;
    ingestLatencyP50Seconds: number | null;
    ingestLatencyP99Seconds: number | null;
  };
}

interface Snapshot {
  time: string;
  api: Status | null;
  offsets: string | null;
  lag: number | null;
  resources: Array<{ CPUPerc: string; MemUsage: string }>;
}

type RecoveryService = 'span-consumer' | 'kafka' | 'clickhouse';
interface FaultEvent {
  service: RecoveryService;
  action: 'stopped' | 'started' | 'ready' | 'readiness-timeout';
  at: string;
}

async function optional<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch {
    return null;
  }
}

function lagFromOffsets(output: string | null): number | null {
  if (!output) return null;
  const lags = output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((row) => row[0] === group && row[1] === rawTopic);
  if (lags.length === 0 || lags.some((row) => !/^\d+$/.test(row[5] ?? ''))) return null;
  return lags.reduce((sum, row) => sum + Number(row[5]), 0);
}

async function snapshot(stack: Stack, resources: boolean): Promise<Snapshot> {
  const time = new Date().toISOString();
  const [api, offsets, usage] = await Promise.all([
    optional(() => http<Status>(apiUrl(), '/api/pipeline/status')),
    optional(() => kafkaCommand(stack, 'kafka-consumer-groups', ['--describe', '--group', group])),
    resources
      ? optional(async () => {
          const ids = (await compose(stack, ['ps', '--status', 'running', '-q']))
            .split(/\r?\n/)
            .filter(Boolean);
          if (ids.length === 0) return [];
          const rows = await docker(['stats', '--no-stream', '--format', '{{json .}}', ...ids]);
          return rows
            .split(/\r?\n/)
            .filter(Boolean)
            .map((row) => JSON.parse(row) as Snapshot['resources'][number]);
        })
      : Promise.resolve(null),
  ]);
  return { time, api, offsets, lag: lagFromOffsets(offsets), resources: usage ?? [] };
}

function max(values: Array<number | null>): number | null {
  const observed = values.filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  return observed.length ? Math.max(...observed) : null;
}

function memoryMb(usage: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|TiB)/.exec(usage);
  if (!match) return NaN;
  const factors: Record<string, number> = {
    B: 1 / 2 ** 20,
    KiB: 1 / 1024,
    MiB: 1,
    GiB: 1024,
    TiB: 2 ** 20,
  };
  return Number(match[1]) * factors[match[2]!]!;
}

async function verifyPartitionCase(options: PipelineOptions) {
  if (options.expectedPartitions === undefined && options.expectedConsumers === undefined)
    return {};
  const [topic, ids] = await Promise.all([
    kafkaCommand(options.stack, 'kafka-topics', ['--describe', '--topic', rawTopic]),
    compose(options.stack, ['ps', '--status', 'running', '-q', 'span-consumer']),
  ]);
  const partitions = Number(/PartitionCount:\s*(\d+)/.exec(topic)?.[1]);
  const consumers = ids.split(/\r?\n/).filter(Boolean).length;
  if (partitions !== options.expectedPartitions || consumers !== options.expectedConsumers) {
    throw new Error(
      `expected ${options.expectedPartitions} partitions / ${options.expectedConsumers} consumers, got ${partitions} / ${consumers}`,
    );
  }
  const members = await waitFor(async () => {
    const output = await kafkaCommand(options.stack, 'kafka-consumer-groups', [
      '--describe',
      '--group',
      group,
      '--members',
      '--verbose',
    ]);
    const assignments = output
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((row) => row[0] === group && /^\d+$/.test(row[4] ?? ''));
    const owned = assignments.reduce((total, row) => total + Number(row[4]), 0);
    return assignments.length === consumers && owned === partitions ? output : undefined;
  }, 30);
  if (!members)
    throw new Error(
      'Kafka group did not assign all configured partitions to the expected membership',
    );
  return { partitions, consumers, topic, members };
}

async function recovery(
  stack: Stack,
  seconds: number,
  outage: number,
  signal: AbortSignal,
  log: (event: FaultEvent) => void,
): Promise<void> {
  const cases = [
    ['span-consumer', true],
    ['kafka', false],
    ['clickhouse', false],
  ] as const;
  const start = performance.now();
  const readiness: Array<Promise<void>> = [];
  try {
    for (const [index, [service, kill]] of cases.entries()) {
      const scheduled = start + ((index + 1) * seconds * 1000) / 4;
      const remaining = Math.max(0, scheduled - performance.now());
      if (!(await delay(remaining, true, { signal }).catch(() => false))) return;
      const { restore, id } = await stopContainer(stack, service, kill);
      try {
        log({ service, action: 'stopped', at: new Date().toISOString() });
        await delay(outage * 1000, undefined, { signal }).catch(() => undefined);
      } finally {
        await restore();
        log({ service, action: 'started', at: new Date().toISOString() });
      }
      const command =
        service === 'span-consumer'
          ? ['wget', '-qO', '/dev/null', 'http://127.0.0.1:4100/ready']
          : service === 'clickhouse'
            ? ['wget', '-qO', '/dev/null', 'http://127.0.0.1:8123/ping']
            : [
                '/opt/kafka/bin/kafka-broker-api-versions.sh',
                '--bootstrap-server',
                'localhost:9092',
              ];
      // Rejoining can take a full Kafka session timeout after an unclean exit.
      // Poll recovery independently so later outages still overlap the workload.
      const probe = waitFor(
        async () => {
          const result = await optional(() => docker(['exec', id, ...command], 10_000));
          return result === null ? undefined : true;
        },
        50,
        signal,
      ).then((ready) => {
        log({
          service,
          action: ready ? 'ready' : 'readiness-timeout',
          at: new Date().toISOString(),
        });
      });
      void probe.catch(() => undefined);
      readiness.push(probe);
    }
  } finally {
    await Promise.all(readiness);
  }
}

export async function pipelineBenchmark(
  benchmark: 'A' | 'B' | 'E' | 'F' | 'synthetic',
  artifacts: Artifacts,
  prefix: string,
  options: PipelineOptions,
) {
  const verify = await verifyPartitionCase(options);
  const audit = !options.synthetic;
  const client = createClickHouse(loadEnv(clickhouseEnvSchema));
  const observations = artifacts.log('requests.jsonl');
  const checkpoints = artifacts.log('pipeline.jsonl');
  const events = artifacts.log('faults.jsonl');
  const snapshots: Snapshot[] = [];
  const faultEvents: FaultEvent[] = [];
  const controller = new AbortController();
  const requestLatencies: number[] = [];
  const requestTimes: number[] = [];
  const sentSynthetic = new Set<string>();
  let sampler: Promise<void> | undefined;
  let faults: Promise<void> | undefined;
  const sample = async () => {
    const entry = await snapshot(options.stack, true);
    snapshots.push(entry);
    checkpoints.append(entry);
    return entry;
  };
  try {
    await artifacts.save('parameters.json', { ...options, ...verify, tracePrefix: prefix });
    if (audit) {
      // Verify the audit mount before load; a missing file after the run is also an error.
      await compose(
        options.stack,
        ['exec', '-T', 'api-gateway', 'test', '-w', '/data/audit'],
        true,
      );
    }
    const send = audit
      ? businessSender(gatewayUrl(), options.seed, options.sampling)
      : syntheticSender(collectorUrl(), options.spansPerTrace);
    if (options.warmup > 0) {
      await runLoad({ ...options.load, seconds: options.warmup }, runPrefix(), send, () => {});
      await delay(3000);
    }
    const before = await sample();
    const loadStarted = new Date().toISOString();
    sampler = (async () => {
      while (!controller.signal.aborted) {
        await delay(5000, undefined, { signal: controller.signal }).catch(() => undefined);
        if (!controller.signal.aborted) await sample();
      }
    })();
    void sampler.catch(() => undefined);
    if (benchmark === 'F') {
      faults = recovery(
        options.stack,
        options.load.seconds,
        options.outage,
        controller.signal,
        (event) => {
          faultEvents.push(event);
          events.append(event);
        },
      );
      void faults.catch(() => controller.abort());
    }
    const result = await runLoad(options.load, prefix, send, (observation) => {
      observations.append(observation);
      requestLatencies.push(observation.elapsedMs);
      if (benchmark === 'F') requestTimes.push(Date.parse(observation.at));
      if (!audit) {
        // Account for every offered span, including requests the collector rejected.
        for (let span = 1; span <= options.spansPerTrace; span++)
          sentSynthetic.add(`${observation.traceId},${span.toString(16).padStart(16, '0')}`);
      }
    });
    const loadFinished = new Date().toISOString();
    await faults;
    const auditDir = join(artifacts.raw, 'audit');
    let drained = false;
    const expected = audit
      ? await (async () => {
          await mkdir(auditDir, { recursive: true });
          const drainStarted = performance.now();
          const quietMs = result.responses.network ? 30_000 : 5000;
          let stableSince = drainStarted;
          let lastExpected = -1;
          let seen = new Set<string>();
          drained =
            (await waitFor(async () => {
              await compose(
                options.stack,
                ['cp', 'api-gateway:/data/audit/.', resolve(auditDir)],
                true,
              );
              seen = await readAudit(
                services.map((service) => join(auditDir, `${service}.csv`)),
                prefix,
              );
              if (seen.size !== lastExpected) {
                stableSince = performance.now();
                lastExpected = seen.size;
              }
              const current = await storedIds(client, prefix, loadStarted);
              const matching = reconcile(seen, current);
              return matching.expectedUnique > 0 &&
                matching.missing.length === 0 &&
                performance.now() - stableSince >= 3000 &&
                performance.now() - drainStarted >= quietMs
                ? true
                : undefined;
            }, options.drain)) === true;
          return seen;
        })()
      : sentSynthetic;
    const syntheticStored = audit
      ? undefined
      : await waitFor(async () => {
          const current = await storedIds(client, prefix, loadStarted);
          return current.length >= expected.size ? current : undefined;
        }, options.drain);
    if (!audit) drained = syntheticStored !== undefined;
    const persisted = syntheticStored ?? (await storedIds(client, prefix, loadStarted));
    const comparison = reconcile(expected, persisted);
    const reconciledAt = new Date().toISOString();
    const latencyRows = await client
      .query({
        query: `SELECT count() AS uniqueRows,
        quantilesExact(0.5, 0.95, 0.99)(lag_ms) AS latency
        FROM (
          SELECT min(dateDiff('millisecond', end_time, ingested_at)) AS lag_ms
          FROM trace_spans
          WHERE startsWith(trace_id, {prefix:String})
            AND start_time >= parseDateTime64BestEffort({start:String}, 3) - INTERVAL 1 MINUTE
          GROUP BY trace_id, span_id
        )`,
        query_params: { prefix, start: loadStarted },
        format: 'JSONEachRow',
        clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
      })
      .then((response) => response.json<{ uniqueRows: string; latency: number[] }>());
    const latency = Number(latencyRows[0]?.uniqueRows) > 0 ? latencyRows[0]?.latency : undefined;
    await Promise.all([
      artifacts.save('reconciliation.json', {
        ...comparison,
        drained,
        loadStarted,
        loadFinished,
        reconciledAt,
      }),
      artifacts.save('expected-ids.json', [...expected]),
      artifacts.save('persisted-ids.json', persisted),
      artifacts.save('workload.json', {
        ...result,
        loadStarted,
        loadFinished,
        decodeLatencyMs: latency,
      }),
    ]);
    controller.abort();
    await sampler;
    const after = await sample();
    const { persistedUnique, expectedUnique, missing, unexpected, duplicateRows } = comparison;
    const atTarget = persistedUnique >= Math.ceil((options.target * options.load.seconds) / 3600);
    const perSecond = persistedUnique / result.trafficSeconds;
    const delta = (key: string) => {
      const first = before.api?.totals[key];
      const last = after.api?.totals[key];
      return first == null ||
        last == null ||
        last < first ||
        (benchmark === 'F' && key !== 'spansExported')
        ? null
        : last - first;
    };
    const records = delta('recordsReceived');
    const restoredAt = faultEvents.filter((event) => event.action === 'started').at(-1)?.at;
    const lastReady = faultEvents.filter((event) => event.action === 'ready').at(-1)?.at;
    const clearedAt =
      lastReady &&
      snapshots.find(
        (entry) => entry.time >= lastReady && entry.time >= loadFinished && entry.lag === 0,
      )?.time;
    const recoveryTimes = (['span-consumer', 'kafka', 'clickhouse'] as const).map((service) => {
      const stopped = faultEvents.find(
        (event) => event.service === service && event.action === 'stopped',
      )?.at;
      const restarted = faultEvents.find(
        (event) => event.service === service && event.action === 'started',
      )?.at;
      const ready = faultEvents.find(
        (event) => event.service === service && event.action === 'ready',
      )?.at;
      const exercised =
        stopped && restarted
          ? requestTimes.some((at) => at >= Date.parse(stopped) && at < Date.parse(restarted))
          : false;
      return {
        service,
        exercised,
        readinessMs: ready && restarted ? Date.parse(ready) - Date.parse(restarted) : null,
      };
    });
    const completedRecovery =
      !!clearedAt && recoveryTimes.every((row) => row.exercised && row.readinessMs !== null);
    const exactMatch =
      drained && expectedUnique > 0 && missing.length === 0 && unexpected.length === 0;
    const acceptance =
      benchmark !== 'A' || options.load.seconds < 3600 || options.sampling !== 1
        ? null
        : exactMatch &&
          persistedUnique >= 1_000_000 &&
          atTarget &&
          (result.responses[201] ?? 0) > 0;
    const usage = snapshots.flatMap((entry) => entry.resources);
    await artifacts.publish({
      benchmark,
      title: {
        A: 'Business ingestion',
        B: 'Kafka partition scaling (synthetic)',
        E: 'Business span loss',
        F: 'Failure recovery',
        synthetic: 'Synthetic OTLP ingestion',
      }[benchmark],
      config: { ...options, ...verify, tracePrefix: prefix },
      passed:
        benchmark === 'A' ? acceptance : exactMatch && (benchmark !== 'F' || completedRecovery),
      summary: [
        metric('sent', 'Requests sent', result.sent),
        metric('schedulerSkips', 'Workload slots skipped', result.skipped),
        metric(
          'offeredSpans',
          audit ? 'Audited sampled spans' : 'Synthetic spans offered',
          expectedUnique,
        ),
        metric('exportedSpans', 'Collector export counter delta', delta('spansExported')),
        metric('kafkaRecords', 'Consumer record counter delta', records),
        metric(
          'kafkaRecordsPerSecond',
          'Kafka records per second',
          records === null ? null : records / result.trafficSeconds,
        ),
        metric('decodedSpans', 'Consumer decode counter delta', delta('spansDecoded')),
        metric('uniqueSpans', 'Unique spans persisted', persistedUnique),
        metric('spansPerSecond', 'Unique spans per load second', perSecond),
        metric('spansPerHour', 'Hourly equivalent', perSecond * 3600),
        ...(benchmark === 'A'
          ? [
              metric('rateTarget', 'Run rate target', atTarget ? 'Met' : 'Missed'),
              metric(
                'sustainedAcceptance',
                'Sustained business acceptance',
                acceptance == null ? 'Not evaluated' : acceptance ? 'Met' : 'Missed',
              ),
            ]
          : []),
        metric('drainStatus', 'Drain status', drained ? 'Settled' : 'Timed out'),
        metric('missingSpans', 'Missing span IDs', missing.length),
        metric('unexpectedSpans', 'Unexpected span IDs', unexpected.length),
        metric('duplicates', 'Extra rows visible before merges', duplicateRows),
        metric(
          'duplicateRate',
          'Visible duplicate row fraction',
          persistedUnique ? duplicateRows / (persistedUnique + duplicateRows) : null,
          'ratio',
        ),
        metric(
          'uniquePersistenceRate',
          'Expected IDs persisted',
          expectedUnique ? (expectedUnique - missing.length) / expectedUnique : null,
          'ratio',
        ),
        metric(
          'maxConsumerLag',
          'Peak sampled Kafka lag',
          max(snapshots.map((entry) => entry.lag)),
        ),
        metric(
          'peakQueue',
          'Peak sampled collector queue',
          max(snapshots.map((entry) => entry.api?.collector.queueSize ?? null)),
        ),
        metric(
          'queueCapacity',
          'Collector queue capacity',
          after.api?.collector.queueCapacity ?? null,
        ),
        metric(
          'peakCpuPercent',
          'Peak container CPU',
          max(usage.map((row) => parseFloat(row.CPUPerc))),
          '%',
        ),
        metric(
          'peakMemoryMb',
          'Peak container memory',
          max(usage.map((row) => memoryMb(row.MemUsage))),
          'MiB',
        ),
        metric('httpP95', 'Load request p95', summaryStats(requestLatencies).p95, 'ms'),
        metric('decodeP50Ms', 'Span end to decode p50', latency?.[0] ?? null, 'ms'),
        metric('decodeP95Ms', 'Span end to decode p95', latency?.[1] ?? null, 'ms'),
        metric('decodeP99Ms', 'Span end to decode p99', latency?.[2] ?? null, 'ms'),
        metric(
          'ingestionP50Seconds',
          'Recent acknowledged insert p50 estimate',
          benchmark === 'F' ? null : (after.api?.consumer.ingestLatencyP50Seconds ?? null),
          's',
        ),
        metric(
          'ingestionP99Seconds',
          'Recent acknowledged insert p99 estimate',
          benchmark === 'F' ? null : (after.api?.consumer.ingestLatencyP99Seconds ?? null),
          's',
        ),
        ...(audit
          ? [metric('checkoutCreated', 'HTTP 201 checkouts', result.responses[201] ?? 0)]
          : []),
        ...(benchmark === 'F'
          ? [
              metric(
                'backlogClearMs',
                'Final restore to observed zero lag',
                clearedAt && restoredAt ? Date.parse(clearedAt) - Date.parse(restoredAt) : null,
                'ms',
              ),
              ...recoveryTimes.map((row) =>
                metric(
                  `${row.service}-ready`,
                  `${row.service} restart to ready`,
                  row.readinessMs,
                  'ms',
                ),
              ),
            ]
          : []),
      ],
      series: {
        keys: [
          { key: 'lag', label: 'Kafka lag' },
          { key: 'queue', label: 'Collector queue' },
        ],
        points: snapshots.map((entry) => ({
          time: entry.time,
          lag: entry.lag,
          queue: entry.api?.collector.queueSize ?? null,
        })),
      },
      notes: [
        audit
          ? 'Real checkout traffic. W3C parent sampling is controlled by the load generator.'
          : 'Synthetic OTLP only. This run does not exercise checkout or its SDKs.',
        'Hourly equivalent uses the offered traffic interval. Persisted counts include the drain period.',
        'Kafka lag is sampled from committed group offsets. Physical duplicates can disappear during background merges.',
        'Shared counters can include traffic outside the run prefix. Per-run counts use exact span IDs.',
      ],
    });
    return result;
  } finally {
    controller.abort();
    await Promise.allSettled([sampler, faults]);
    await Promise.all([observations.close(), checkpoints.close(), events.close(), client.close()]);
  }
}
