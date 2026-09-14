import { createClickHouse } from '@tracepulse/clickhouse-client';
import type { ClickHouseClient } from '@tracepulse/clickhouse-client';
import { clickhouseEnvSchema, loadEnv } from '@tracepulse/configuration';
import {
  apiUrl,
  changeFault,
  gatewayUrl,
  http,
  metric,
  summaryStats,
  waitFor,
} from './operations.js';
import type { Artifacts } from './operations.js';
import { businessSender, runLoad, runPrefix } from './workload.js';
import type { LoadResult } from './workload.js';

interface Receipt {
  eventId: string;
  receivedAt: string;
  type: string;
  title: string;
  incidentId: string | null;
  conditionSince: string | null;
  at: string | null;
  sentAt: string | null;
}

interface Transition {
  eventId: string;
  incidentId: string;
  conditionSince: string;
  at: string;
}

interface SloStatus {
  alert: { status: string };
}

const sloPath = '/api/slos/checkout-availability';
const receiver = () => process.env.WEBHOOK_RECEIVER_URL || 'http://localhost:4900';

const since = (a: string | null, b: string | null): number | null =>
  a && b ? Date.parse(a) - Date.parse(b) : null;

async function firingTransition(client: ClickHouseClient, onset: string) {
  const response = await client.query({
    query: `SELECT payload FROM incident_events FINAL
      WHERE alert_key = 'checkout-availability' AND type IN ('firing', 'reopened')
        AND at >= parseDateTime64BestEffort({onset:String}, 3)
      ORDER BY at ASC LIMIT 10`,
    query_params: { onset },
    format: 'JSONEachRow',
  });
  const rows = await response.json<{ payload: string }>();
  return rows
    .map((row) => JSON.parse(row.payload) as Transition)
    .find((row) => row.conditionSince >= onset);
}

async function receipts(sinceAt: string) {
  const response = await http<{ receipts: Receipt[] }>(
    receiver(),
    `/receipts?since=${encodeURIComponent(sinceAt)}&limit=1000`,
  );
  return response.receipts;
}

export async function alertBenchmark(
  artifacts: Artifacts,
  options: {
    rates: number[];
    trials: number;
    rate: number;
    seconds: number;
    warmup: number;
    recovery: number;
    seed: number;
    requireRecovery: boolean;
    requireNotification: boolean;
  },
) {
  await http(receiver(), '/health');
  await http(apiUrl(), '/api/demo/faults');
  const requests = artifacts.log('requests.jsonl');
  const samples = artifacts.log('alert-observations.jsonl');
  const client = createClickHouse(loadEnv(clickhouseEnvSchema));
  const results: Array<{
    trial: number;
    probability: number;
    faultAt: string;
    workload: LoadResult;
    warmup: LoadResult;
    recovered: { workload: LoadResult; status: string; receipt?: Receipt } | null;
    transition: Transition | undefined;
    notification: Receipt | undefined;
    realizedErrorRate: number | null;
    timings: Record<
      'qualifyingMs' | 'onsetMs' | 'evaluationToTransitionMs' | 'transitionToSendMs' | 'deliveryMs',
      number | null
    > | null;
    schedulingSeconds: number | null;
    evaluations: unknown[];
    decodeLatency: unknown[];
  }> = [];
  const send = businessSender(gatewayUrl(), options.seed, 1);
  const traffic = (prefix: string, seconds: number, trial: number, phase: string) =>
    runLoad(
      {
        profile: 'constant',
        seconds,
        rate: options.rate,
        peakRate: options.rate,
        concurrency: 200,
      },
      prefix,
      send,
      (row) => requests.append({ ...row, trial, phase }),
    );
  try {
    for (const probability of options.rates) {
      for (let index = 0; index < options.trials; index++) {
        const trial: number = results.length + 1;
        const warmup = await traffic(runPrefix(), options.warmup, trial, 'warmup');
        const before = await http<SloStatus>(apiUrl(), sloPath);
        if (!['NORMAL', 'RESOLVED'].includes(before.alert.status))
          throw new Error(
            `checkout SLO was already ${before.alert.status}; use a fresh stack or wait for recovery`,
          );
        const prefix = runPrefix();
        const fault = await changeFault({
          service: 'api-gateway',
          routePrefix: '/api/checkout',
          kind: 'error',
          probability,
          statusCode: 503,
          label: `benchmark-g-${trial}`,
          durationSeconds: Math.min(3600, options.seconds + 15),
        });
        let notification: Receipt | undefined;
        let workload;
        let schedulingSeconds: number | null = null;
        const controller = new AbortController();
        const sample = waitFor<never>(
          async () => {
            const [status, metrics] = await Promise.allSettled([
              http<SloStatus>(apiUrl(), sloPath),
              fetch(
                new URL('/metrics', process.env.SLO_ENGINE_HOST_URL || 'http://localhost:4200'),
                {
                  signal: AbortSignal.timeout(2000),
                },
              ).then((response) => response.text()),
            ]);
            if (metrics.status === 'fulfilled') {
              const found = /^slo_engine_scheduling_delay_seconds\s+([\d.e+-]+)$/m.exec(
                metrics.value,
              );
              schedulingSeconds = found ? Number(found[1]) : null;
            }
            samples.append({ trial, at: new Date().toISOString(), status, schedulingSeconds });
            return undefined;
          },
          options.seconds + 45,
          controller.signal,
        );
        void sample.catch(() => undefined);
        try {
          workload = await traffic(prefix, options.seconds, trial, 'fault');
        } finally {
          await fault.restore();
        }
        let transition: Transition | undefined;
        try {
          notification = await waitFor(async () => {
            transition ??= await firingTransition(client, fault.at);
            if (!transition) return;
            return (await receipts(fault.at)).find(
              (entry) => entry.eventId === transition!.eventId,
            );
          }, 40);
        } finally {
          controller.abort();
          await sample;
        }
        const timings = notification
          ? {
              onsetMs: since(notification.receivedAt, fault.at),
              qualifyingMs: since(notification.receivedAt, transition?.conditionSince ?? null),
              evaluationToTransitionMs: since(
                transition?.at ?? null,
                transition?.conditionSince ?? null,
              ),
              transitionToSendMs: since(notification.sentAt, notification.at),
              deliveryMs: since(notification.receivedAt, notification.sentAt),
            }
          : null;
        const evaluations = await client
          .query({
            query: `SELECT * FROM slo_evaluations WHERE slo_name = 'checkout-availability'
            AND evaluated_at >= parseDateTime64BestEffort({onset:String}, 3)
            AND evaluated_at <= parseDateTime64BestEffort({end:String}, 3)
            ORDER BY evaluated_at, window_seconds`,
            query_params: { onset: fault.at, end: new Date().toISOString() },
            format: 'JSONEachRow',
          })
          .then((response) => response.json());
        const decodeLatency = await client
          .query({
            query: `SELECT count() AS rows,
            quantilesExact(0.50, 0.95, 0.99)(dateDiff('millisecond', end_time, ingested_at)) AS ms
            FROM trace_spans WHERE startsWith(trace_id, {prefix:String})
            AND start_time >= parseDateTime64BestEffort({onset:String}, 3) - INTERVAL 1 MINUTE`,
            query_params: { prefix, onset: fault.at },
            format: 'JSONEachRow',
          })
          .then((response) => response.json());
        const needsRecovery =
          options.requireRecovery || trial < options.trials * options.rates.length;
        const recovered = needsRecovery
          ? await (async () => {
              // Healthy traffic must continue while the windows age and the incident resolves.
              const recoveredAt = await traffic(runPrefix(), options.recovery, trial, 'recovery');
              const status = await http<SloStatus>(apiUrl(), sloPath);
              const receipt = transition
                ? await waitFor(
                    async () =>
                      (await receipts(fault.at)).find(
                        (entry) =>
                          entry.type === 'resolved' && entry.incidentId === transition?.incidentId,
                      ),
                    10,
                  )
                : undefined;
              return { workload: recoveredAt, status: status.alert.status, receipt };
            })()
          : null;
        results.push({
          trial,
          probability,
          faultAt: fault.at,
          workload,
          warmup,
          recovered,
          transition,
          notification,
          realizedErrorRate: workload.sent
            ? Object.entries(workload.responses)
                .filter(([status]) => /^5\d\d$/.test(status))
                .reduce((sum, [, count]) => sum + count, 0) / workload.sent
            : null,
          timings,
          schedulingSeconds,
          evaluations,
          decodeLatency,
        });
      }
    }
    await artifacts.save('trials.json', results);
    const values = (key: 'qualifyingMs' | 'onsetMs' | 'deliveryMs') =>
      results.flatMap((result) => (result.timings?.[key] == null ? [] : [result.timings[key]!]));
    const qualifying = summaryStats(values('qualifyingMs'));
    const onset = summaryStats(values('onsetMs'));
    const delivery = summaryStats(values('deliveryMs'));
    const qualifyingTrials = results.filter((result) => result.transition);
    const failed = qualifyingTrials.some((result) => {
      const ms = result.timings?.qualifyingMs;
      return (
        ms == null ||
        ms < 0 ||
        ms > 30_000 ||
        (options.requireRecovery &&
          (!result.recovered?.receipt || !['NORMAL', 'RESOLVED'].includes(result.recovered.status)))
      );
    });
    const passed = qualifyingTrials.length ? !failed : options.requireNotification ? false : null;
    await artifacts.publish({
      benchmark: 'G',
      title: 'Availability breach notification latency',
      config: { ...options, rulesFile: process.env.SLO_RULES_FILE || './configs/slo-rules.yaml' },
      passed,
      summary: [
        metric('trials', 'Trials', results.length),
        metric('qualified', 'Persisted firing transitions', qualifyingTrials.length),
        metric('notifications', 'Qualifying notifications recorded', values('qualifyingMs').length),
        metric(
          'noNotification',
          'Firing transitions without a receipt',
          qualifyingTrials.length - values('qualifyingMs').length,
        ),
        ...Object.entries(qualifying).map(([key, value]) =>
          metric(
            key === 'p95' ? 'alertLatencyP95Ms' : `qualifying-${key}`,
            `Qualifying evaluation to receipt ${key}`,
            value,
            'ms',
          ),
        ),
        ...Object.entries(onset).map(([key, value]) =>
          metric(`onset-${key}`, `Failure onset to receipt ${key}`, value, 'ms'),
        ),
        ...Object.entries(delivery).map(([key, value]) =>
          metric(`delivery-${key}`, `Webhook send to receipt ${key}`, value, 'ms'),
        ),
      ],
      notes: [
        'Threshold timing begins at the first qualifying engine evaluation. No notification can be the expected outcome below the configured threshold. See the recorded evaluation rows for individual trial evidence.',
      ],
    });
    if ((options.requireNotification || options.requireRecovery) && passed !== true)
      throw new Error('a required checkout notification or recovery was missing or late');
  } finally {
    await Promise.all([requests.close(), samples.close(), client.close()]);
  }
}
