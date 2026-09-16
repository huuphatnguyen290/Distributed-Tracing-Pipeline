import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { alertBenchmark } from './alert-benchmark.js';
import { insertionBenchmark, queryBenchmark } from './database-benchmarks.js';
import { Artifacts, changeFault, compose, gatewayUrl, metric, summaryStats } from './operations.js';
import { pipelineBenchmark } from './pipeline-benchmark.js';
import type { PipelineOptions } from './pipeline-benchmark.js';
import { businessSender, runLoad, runPrefix } from './workload.js';
import type { LoadOptions } from './workload.js';

const commands = [
  'ingestion',
  'partitions',
  'inserts',
  'queries',
  'loss',
  'recovery',
  'alerts',
  'synthetic',
  'load',
] as const;
type Command = (typeof commands)[number];
const valueOptions = [
  'rate',
  'peak-rate',
  'duration-seconds',
  'concurrency',
  'profile',
  'seed',
  'warmup-seconds',
  'drain-seconds',
  'sampling-rate',
  'spans-per-trace',
  'target-spans-per-hour',
  'stack',
  'outage-seconds',
  'partitions',
  'consumers',
  'rows',
  'batches',
  'sizes',
  'repeats',
  'recovery-seconds',
  'error-rates',
  'trials',
  'fault-schedule',
] as const;
type ValueOption = (typeof valueOptions)[number];
const options = {
  ...(Object.fromEntries(valueOptions.map((key) => [key, { type: 'string' as const }])) as Record<
    ValueOption,
    { type: 'string' }
  >),
  'clear-clickhouse-caches': { type: 'boolean' },
  'require-recovery': { type: 'boolean' },
  'require-notification': { type: 'boolean' },
  matrix: { type: 'boolean' },
  help: { type: 'boolean' },
} as const;
const { positionals, values } = parseArgs({ options, allowPositionals: true });

function numeric(name: ValueOption, fallback: number, min: number, max: number, integer = true) {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  )
    throw new Error(
      `--${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`,
    );
  return value;
}

function list(name: ValueOption, fallback: string, min: number, max: number, integer = true) {
  const items = (values[name] ?? fallback)
    .split(',')
    .map((value) => (value.trim() ? Number(value) : NaN));
  if (
    items.length > 32 ||
    items.some(
      (value) =>
        !Number.isFinite(value) ||
        value < min ||
        value > max ||
        (integer && !Number.isInteger(value)),
    )
  )
    throw new Error(
      `--${name} needs 1–32 comma-separated ${integer ? 'integers' : 'numbers'} from ${min} to ${max}`,
    );
  return items;
}

function select<T extends string>(value: string, name: string, allowed: readonly T[]): T {
  const match = allowed.find((candidate) => candidate === value);
  if (!match) throw new Error(`${name} must be one of ${allowed.join(', ')}`);
  return match;
}

async function scheduledFaults(
  path: string,
  seconds: number,
  signal: AbortSignal,
  record: (row: object) => void,
) {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('fault schedule must be a JSON array');
  const entries = raw.map(
    (item: { atSeconds?: number; durationSeconds?: number; service?: string; kind?: string }) => {
      const { atSeconds, durationSeconds, ...fault } = item;
      if (
        !Number.isInteger(atSeconds) ||
        atSeconds! < 0 ||
        atSeconds! >= seconds ||
        !Number.isInteger(durationSeconds) ||
        durationSeconds! < 1 ||
        atSeconds! + durationSeconds! > seconds
      )
        throw new Error(
          'scheduled faults need integer start and duration seconds inside the traffic interval',
        );
      return { atSeconds: atSeconds!, durationSeconds: durationSeconds!, fault };
    },
  );
  await Promise.all(
    entries.map(async ({ atSeconds, durationSeconds, fault }) => {
      if (!(await delay(atSeconds * 1000, true, { signal }).catch(() => false))) return;
      const { at, restore } = await changeFault({ ...fault, durationSeconds });
      try {
        record({ ...fault, at, durationSeconds });
        await delay(durationSeconds * 1000, undefined, { signal }).catch(() => undefined);
      } finally {
        await restore();
      }
    }),
  );
}

async function main() {
  if (values.help || positionals.length === 0) {
    console.log(
      `Usage: node scripts/dist/main.js <${commands.join('|')}> [options]\nSee docs/BENCHMARKS.md for options and examples.`,
    );
    return;
  }
  if (positionals.length !== 1) throw new Error('choose one command');
  const command: Command = select(positionals[0]!, 'command', commands);
  const prefix = runPrefix();
  const seed = numeric('seed', 42, 0, 2 ** 32 - 1);
  const rate = numeric(
    'rate',
    command === 'synthetic' || command === 'partitions' ? 250 : 25,
    0.1,
    5000,
    false,
  );
  const load: LoadOptions = {
    profile: select(values.profile ?? 'constant', '--profile', ['constant', 'ramp', 'burst']),
    rate,
    peakRate: numeric('peak-rate', Math.max(100, rate), rate, 5000, false),
    concurrency: numeric('concurrency', 200, 1, 2000),
    seconds: numeric(
      'duration-seconds',
      command === 'recovery' ? 180 : 60,
      1,
      command === 'alerts' ? 3585 : 86_400,
    ),
  };
  const warmup = numeric('warmup-seconds', 15, 0, 3600);
  const sampling = numeric('sampling-rate', 1, 0, 1, false);
  const spansPerTrace = numeric('spans-per-trace', 8, 1, 512);
  const artifact = () => Artifacts.create(command, prefix);
  if (command === 'inserts') {
    return insertionBenchmark(
      await artifact(),
      prefix,
      numeric('rows', 10_000, 1, 10_000_000),
      list('batches', '1,100,500,1000,5000,10000', 1, 10_000),
    );
  }
  if (command === 'queries') {
    return queryBenchmark(
      await artifact(),
      prefix,
      list('sizes', '100000,1000000,5000000', 3, 10_000_000),
      numeric('repeats', 10, 1, 1000),
      values['clear-clickhouse-caches'] ?? false,
    );
  }
  if (command === 'alerts') {
    return alertBenchmark(await artifact(), {
      rates: list('error-rates', '0.01,0.05,0.1,0.25,1', 0, 1, false),
      trials: numeric('trials', 1, 1, 100),
      rate,
      seconds: load.seconds,
      warmup,
      seed,
      recovery: numeric('recovery-seconds', 420, 1, 7200),
      requireRecovery: values['require-recovery'] ?? false,
      requireNotification: values['require-notification'] ?? false,
    });
  }
  if (command === 'load') {
    const artifacts = await artifact();
    const controller = new AbortController();
    const log = artifacts.log('requests.jsonl');
    const events = artifacts.log('faults.jsonl');
    const latencies: number[] = [];
    const schedule =
      values['fault-schedule'] &&
      scheduledFaults(values['fault-schedule'], load.seconds, controller.signal, events.append);
    if (schedule) void schedule.catch(() => controller.abort());
    try {
      const result = await runLoad(
        load,
        prefix,
        businessSender(gatewayUrl(), seed, sampling),
        (row) => {
          log.append(row);
          latencies.push(row.elapsedMs);
        },
      );
      await schedule;
      await artifacts.publish({
        benchmark: 'load',
        title: 'Seeded checkout workload',
        config: { ...load, seed, sampling, prefix },
        summary: [
          metric('sent', 'Requests sent', result.sent),
          metric('skipped', 'Skipped workload slots', result.skipped),
          metric('httpP95', 'HTTP latency p95', summaryStats(latencies).p95, 'ms'),
          ...Object.entries(result.responses).map(([status, count]) =>
            metric(`status-${status}`, `Result ${status}`, count),
          ),
        ],
      });
    } finally {
      controller.abort();
      await Promise.allSettled([schedule || undefined]);
      await Promise.all([log.close(), events.close()]);
    }
    return;
  }
  const identifiers = {
    ingestion: 'A',
    partitions: 'B',
    loss: 'E',
    recovery: 'F',
    synthetic: 'synthetic',
  } as const;
  const stack = select(
    values.stack ?? (command === 'recovery' ? 'chaos' : 'benchmark'),
    '--stack',
    ['dev', 'benchmark', 'chaos'],
  );
  const settings: PipelineOptions = {
    load,
    seed,
    warmup,
    sampling,
    spansPerTrace,
    stack,
    synthetic: command === 'partitions' || command === 'synthetic',
    drain: numeric('drain-seconds', 90, 1, 3600),
    target: numeric('target-spans-per-hour', 1_000_000, 1, 100_000_000),
    outage: numeric('outage-seconds', 15, 1, 1800),
    ...(command === 'partitions' && {
      expectedPartitions: numeric('partitions', 12, 1, 256),
      expectedConsumers: numeric('consumers', 2, 1, 64),
    }),
  };
  if (command === 'recovery' && (stack !== 'chaos' || load.seconds < 4 * (settings.outage + 5)))
    throw new Error(
      'recovery needs the chaos stack and at least four times (outage seconds + 5) of traffic',
    );
  if (values.matrix) {
    if (command !== 'partitions' || stack !== 'benchmark')
      throw new Error('--matrix requires the replicated partition benchmark');
    const environment = {
      COMPOSE_PROJECT_NAME: process.env.COMPOSE_PROJECT_NAME,
      TRACE_TOPIC_PARTITIONS: process.env.TRACE_TOPIC_PARTITIONS,
      BENCHMARK_CONSUMERS: process.env.BENCHMARK_CONSUMERS,
    };
    try {
      for (const partitions of [1, 4, 8, 12, 24]) {
        for (const consumers of [1, 2, 4, 8]) {
          const casePrefix = runPrefix();
          process.env.COMPOSE_PROJECT_NAME = `tracepulse-matrix-${casePrefix}`;
          process.env.TRACE_TOPIC_PARTITIONS = String(partitions);
          process.env.BENCHMARK_CONSUMERS = String(consumers);
          console.log(`Benchmarking ${partitions} partitions with ${consumers} consumers`);
          try {
            await compose(
              'benchmark',
              ['up', '--build', '--wait', '--wait-timeout', '240'],
              false,
              900_000,
            );
            await pipelineBenchmark(
              'B',
              await Artifacts.create('partitions', casePrefix),
              casePrefix,
              {
                ...settings,
                expectedPartitions: partitions,
                expectedConsumers: consumers,
              },
            );
          } finally {
            await compose('benchmark', ['down', '--volumes']);
          }
        }
      }
    } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    return;
  }
  await pipelineBenchmark(identifiers[command], await artifact(), prefix, settings);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
