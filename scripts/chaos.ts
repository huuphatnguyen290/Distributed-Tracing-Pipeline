import { setTimeout as delay } from 'node:timers/promises';
import {
  apiUrl,
  changeFault,
  gatewayUrl,
  http,
  metric,
  stopContainer,
  summaryStats,
} from './operations.js';
import type { Artifacts } from './operations.js';
import { businessSender, runLoad, runPrefix } from './workload.js';

const titles = {
  A: 'Payment latency',
  B: 'Payment HTTP failures',
  C: 'Inventory timeouts',
  D: 'Order service stops',
  E: 'One Kafka broker stops',
  F: 'One span consumer is killed',
  G: 'ClickHouse interruption',
  H: 'Checkout traffic spike',
};

export type Scenario = keyof typeof titles;

export async function chaosRun(
  artifacts: Artifacts,
  scenario: Scenario,
  options: {
    seconds: number;
    rate: number;
    peakRate: number;
    seed: number;
    errorRate: number;
    latency: number;
    warmup: number;
    recovery: number;
  },
) {
  await http(apiUrl(), '/api/demo/faults');
  const log = artifacts.log('pipeline.jsonl');
  const requests = artifacts.log('requests.jsonl');
  const controller = new AbortController();
  const timeline: Array<{ phase: string; at: string }> = [];
  const latency: number[] = [];
  const send = businessSender(gatewayUrl(), options.seed, 1);
  const base = {
    profile: 'constant',
    rate: options.rate,
    peakRate: options.rate,
    concurrency: 200,
  } as const;
  const phase = (name: string, duration: number, rate = options.rate) => {
    timeline.push({ phase: name, at: new Date().toISOString() });
    if (duration <= 0) return Promise.resolve(null);
    return runLoad({ ...base, rate, seconds: duration }, runPrefix(), send, (row) => {
      requests.append({ phase: name, ...row });
      if (name === 'fault') latency.push(row.elapsedMs);
    });
  };
  const samples = (async () => {
    while (!controller.signal.aborted) {
      const started = performance.now();
      const [pipeline, slo, traces, dependencies] = await Promise.allSettled(
        [
          http(apiUrl(), '/api/pipeline/status'),
          http(apiUrl(), '/api/slos/checkout-availability'),
          http(apiUrl(), '/api/traces?limit=1'),
          http(apiUrl(), '/api/dependencies'),
        ].map(async (request) => ({
          response: await request,
          elapsedMs: performance.now() - started,
        })),
      );
      log.append({ time: new Date().toISOString(), pipeline, slo, traces, dependencies });
      await delay(5000, undefined, { signal: controller.signal }).catch(() => undefined);
    }
  })();
  void samples.catch(() => undefined);
  try {
    const baseline = await phase('baseline', options.warmup);
    const expires = Math.min(3600, options.seconds + 15);
    const faults = {
      A: { service: 'payment-service', kind: 'latency', latencyMs: options.latency },
      B: {
        service: 'payment-service',
        kind: 'error',
        statusCode: 503,
        probability: options.errorRate,
      },
      C: { service: 'inventory-service', kind: 'timeout', latencyMs: 5000 },
    } as const;
    let restore: (() => Promise<void>) | undefined;
    if (scenario === 'A' || scenario === 'B' || scenario === 'C')
      restore = (
        await changeFault({
          ...faults[scenario],
          durationSeconds: expires,
          label: `chaos-${scenario}`,
        })
      ).restore;
    if (scenario === 'D') restore = (await stopContainer('chaos', 'order-service')).restore;
    if (scenario === 'E') restore = (await stopContainer('chaos', 'kafka')).restore;
    if (scenario === 'F') restore = (await stopContainer('chaos', 'span-consumer', true)).restore;
    if (scenario === 'G') restore = (await stopContainer('chaos', 'clickhouse')).restore;
    let fault;
    try {
      fault = await phase(
        'fault',
        options.seconds,
        scenario === 'H' ? options.peakRate : options.rate,
      );
    } finally {
      await restore?.();
    }
    const recovery = await phase('recovery', options.recovery);
    await artifacts.save('phases.json', {
      timeline,
      baseline,
      fault,
      recovery,
      faultLatencies: summaryStats(latency),
    });
    await artifacts.publish({
      benchmark: `chaos-${scenario}`,
      title: titles[scenario],
      config: options,
      summary: [
        metric('sent', 'Requests during fault', fault?.sent ?? null),
        metric('skipped', 'Skipped workload slots', fault?.skipped ?? null),
        metric('latencyP95Ms', 'Request p95 during fault', summaryStats(latency).p95, 'ms'),
        ...Object.entries(fault?.responses ?? {}).map(([status, count]) =>
          metric(`http-${status}`, `HTTP ${status}`, count),
        ),
      ],
    });
  } finally {
    controller.abort();
    await Promise.all([samples, requests.close()]).finally(() => log.close());
  }
}
