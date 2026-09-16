import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { availableParallelism, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cleanup = new Set<() => Promise<void>>();

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  process.once(signal, () => {
    void Promise.allSettled([...cleanup].map((restore) => restore())).then((results) => {
      for (const result of results) if (result.status === 'rejected') console.error(result.reason);
      process.exit(code);
    });
  });
}

function registerRestore(action: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const restore = () => {
    pending ??= action().then(
      () => {
        cleanup.delete(restore);
      },
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    );
    return pending;
  };
  cleanup.add(restore);
  return restore;
}
export const apiUrl = () => process.env.OBSERVABILITY_URL || 'http://localhost:4000';
export const gatewayUrl = () => process.env.GATEWAY_URL || 'http://localhost:3000';
export const collectorUrl = () =>
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318';

export async function http<T>(
  base: string,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const url = new URL(path, base);
  const request = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(base === apiUrl() &&
        process.env.API_TOKEN && { authorization: `Bearer ${process.env.API_TOKEN}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!request.ok)
    throw new Error(`${method} ${url.pathname}: HTTP ${request.status} ${await request.text()}`);
  return (request.status === 204 ? null : await request.json()) as T;
}

export async function docker(args: string[], timeout = 60_000): Promise<string> {
  const { stdout } = await execute('docker', args, { timeout, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

type Stack = 'dev' | 'benchmark' | 'chaos';

export function compose(
  stack: Stack,
  args: string[],
  audit = false,
  timeout = 60_000,
): Promise<string> {
  const files = ['-f', 'docker-compose.yml'];
  if (stack !== 'dev') files.push('-f', 'docker-compose.benchmark.yml');
  if (stack === 'chaos') files.push('-f', 'docker-compose.chaos.yml');
  if (audit) files.push('-f', 'docker-compose.audit.yml');
  const project =
    process.env.COMPOSE_PROJECT_NAME || (stack === 'dev' ? 'tracepulse' : `tracepulse-${stack}`);
  return docker(['compose', '-p', project, ...files, ...args], timeout);
}

export function kafkaCommand(stack: Stack, script: string, args: string[]): Promise<string> {
  const broker = stack === 'dev' ? 'kafka' : 'kafka-2';
  return compose(stack, [
    'exec',
    '-T',
    broker,
    `/opt/kafka/bin/${script}.sh`,
    '--bootstrap-server',
    `${broker}:9092`,
    ...args,
  ]);
}

export async function changeFault(body: Record<string, unknown>) {
  const fault = await http<{ id: string; createdAt: string }>(
    apiUrl(),
    '/api/demo/faults',
    'POST',
    body,
  );
  const restore = registerRestore(async () => {
    try {
      await http(apiUrl(), `/api/demo/faults/${encodeURIComponent(fault.id)}`, 'DELETE');
    } catch (error) {
      if (!String(error).includes('HTTP 404')) throw error;
    }
  });
  return { at: fault.createdAt, restore };
}

export async function stopContainer(stack: Stack, service: string, kill = false) {
  // Pass the ID back to docker start so scaled workers can be restarted individually.
  const ids = (await compose(stack, ['ps', '--status', 'running', '-q', service]))
    .split(/\r?\n/)
    .filter(Boolean);
  if (ids.length === 0) throw new Error(`no running ${service} in the ${stack} stack`);
  const id = ids[0]!;
  const policy = kill
    ? (JSON.parse(
        await docker(['inspect', '--format', '{{json .HostConfig.RestartPolicy}}', id]),
      ) as { Name: string; MaximumRetryCount: number })
    : undefined;
  const originalPolicy =
    policy?.Name === 'on-failure' && policy.MaximumRetryCount > 0
      ? `on-failure:${policy.MaximumRetryCount}`
      : policy?.Name || 'no';
  const updateRestart = (value: string) => docker(['update', '--restart', value, id]);
  const stopped = (async () => {
    if (originalPolicy !== 'no') await updateRestart('no');
    await docker(kill ? ['kill', id] : ['stop', '--time', '5', id]);
  })();
  const restore = registerRestore(async () => {
    await stopped.catch(() => undefined);
    if (originalPolicy !== 'no') await updateRestart(originalPolicy);
    await docker(['start', id]);
  });
  try {
    await stopped;
  } catch (error) {
    await restore();
    throw error;
  }
  return { restore, id };
}

export async function waitFor<T>(
  check: () => Promise<T | undefined>,
  seconds: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const deadline = performance.now() + seconds * 1000;
  do {
    if (signal?.aborted) return;
    const result = await check();
    if (result !== undefined) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    try {
      await delay(Math.min(1000, remaining), undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  } while (!signal?.aborted);
}

export interface Metric {
  key: string;
  label: string;
  value: string | number | null;
  unit?: string;
}

export const metric = (
  key: string,
  label: string,
  value: Metric['value'],
  unit?: string,
): Metric => ({ key, label, value, ...(unit && { unit }) });

export function summaryStats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] ?? null;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/** A scrape gap or observed reset breaks the interval used to calculate a delta. */
export function counterDelta(values: ReadonlyArray<number | null | undefined>): number | null {
  const first = values[0];
  const last = values.at(-1);
  if (values.length < 2 || first == null || last == null) return null;
  if (values.some((value, index) => value == null || (values[index - 1] ?? value) > value))
    return null;
  return last - first;
}

export class Artifacts {
  private constructor(
    readonly name: string,
    readonly startedAt: string,
    readonly root: string,
    readonly raw: string,
  ) {}

  static async create(kind: string, prefix: string) {
    const startedAt = new Date().toISOString();
    const name = `${kind}-${startedAt.replace(/[:.]/g, '-')}-${prefix}`;
    const root = process.env.BENCHMARK_RESULTS_DIR || 'benchmarks/results';
    const raw = join(root, 'raw', name);
    await mkdir(raw, { recursive: true });
    return new Artifacts(name, startedAt, root, raw);
  }

  async save(file: string, value: unknown) {
    await writeFile(join(this.raw, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  }

  log(file: string) {
    const stream = createWriteStream(join(this.raw, file), { flags: 'wx' });
    const completion = finished(stream);
    void completion.catch(() => undefined);
    return {
      append: (item: unknown) => {
        if (stream.errored) throw stream.errored;
        stream.write(JSON.stringify(item) + '\n');
      },
      close: async () => {
        stream.end();
        await completion;
      },
    };
  }

  async publish(result: {
    benchmark: string;
    title: string;
    config: object;
    summary: Metric[];
    notes?: string[];
    passed?: boolean | null;
    series?: object;
  }) {
    const file = join(this.root, `${this.name}.json`);
    const temporary = join(this.raw, 'result.tmp');
    await this.save('result.tmp', {
      ...result,
      schemaVersion: 1,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        platform: platform(),
        node: process.version,
        cpus: availableParallelism(),
        memoryBytes: totalmem(),
      },
      rawArtifacts: `raw/${this.name}`,
    });
    await rename(temporary, file);
    console.log(file);
  }
}
