import { z } from 'zod';
import type { RouteRegistry } from '../openapi.js';
import type { Snapshot } from '../pipeline-sampler.js';
import type { ApiDeps } from './deps.js';

const windowQuery = z.object({
  window: z.coerce.number().int().min(10).max(900).default(60).describe('Rate window in seconds'),
});

/** Per-second rate between two snapshots; null when either side is missing. */
function rateBetween(a: Snapshot, b: Snapshot, key: string): number | null {
  const then = a.values[key];
  const now = b.values[key];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  // A counter that went down means the process restarted; count from zero.
  const delta = now < then ? now : now - then;
  return delta / ((b.at - a.at) / 1000);
}

/** Window for the stored-span count: recent enough to stay cheap. */
const STORED_WINDOW_MS = 15 * 60_000;

const sumOrNull = (...values: Array<number | null>): number | null =>
  values.every((x) => x === null) ? null : values.reduce<number>((n, x) => n + (x ?? 0), 0);

export function registerPipelineRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  const { sampler } = deps;

  routes.add({
    method: 'GET',
    url: '/api/pipeline/status',
    tag: 'pipeline',
    summary: 'Health of collector, Kafka consumer, storage and SLO engine, from their own metrics',
    query: windowQuery,
    handler: async ({ query }) => {
      const windowMs = query.window * 1000;
      const latest = sampler.latest();
      const now = Date.now();
      const [consumers, freshness, stored] = await Promise.all([
        deps.upstream.consumerStatus(),
        deps.analytics.freshness().catch(() => null),
        deps.analytics
          .storedSpans({ from: new Date(now - STORED_WINDOW_MS), to: new Date(now) })
          .catch(() => null),
      ]);
      const v = (key: string) => latest?.values[key] ?? null;
      const rate = (key: string) => sampler.rate(key, windowMs);
      return {
        sampledAt: latest ? new Date(latest.at).toISOString() : null,
        windowSeconds: query.window,
        components: latest?.up ?? {},
        collector: {
          acceptedPerSecond: rate('collector.accepted'),
          refusedPerSecond: rate('collector.refused'),
          exportedPerSecond: rate('collector.sent'),
          exportFailuresPerSecond: rate('collector.sendFailed'),
          queueSize: v('collector.queueSize'),
          queueCapacity: v('collector.queueCapacity'),
        },
        consumer: {
          recordsPerSecond: rate('consumer.records'),
          decodedPerSecond: rate('consumer.decoded'),
          persistedPerSecond: rate('consumer.persisted'),
          rejectedPerSecond: rate('consumer.rejected'),
          deadLetteredPerSecond: rate('consumer.deadLettered'),
          duplicatesInBatchPerSecond: rate('consumer.duplicatesInBatch'),
          insertFailuresPerSecond: rate('consumer.insertFailures'),
          // Every failed or rejected insert attempt is retried (whole, or bisected on data errors).
          insertRetriesPerSecond: sumOrNull(
            rate('consumer.insertFailures'),
            rate('consumer.insertDataErrors'),
          ),
          lag: v('consumer.lag'),
          bufferedSpans: v('consumer.buffered'),
          paused: (v('consumer.paused') ?? 0) > 0,
          storageDegraded: (v('consumer.degraded') ?? 0) > 0,
          ingestLatencyP50Seconds: sampler.latencyQuantile(0.5, windowMs),
          ingestLatencyP99Seconds: sampler.latencyQuantile(0.99, windowMs),
          instances: consumers,
        },
        totals: {
          spansAccepted: v('collector.accepted'),
          spansPersisted: v('consumer.persisted'),
          spansDeadLettered: v('consumer.deadLettered'),
          spansRejected: v('consumer.rejected'),
          spansExported: v('collector.sent'),
          spansRefused: v('collector.refused'),
          recordsReceived: v('consumer.records'),
          spansDecoded: v('consumer.decoded'),
          duplicatesInBatch: v('consumer.duplicatesInBatch'),
          redeliveredSkipped: v('consumer.redeliveredSkipped'),
          insertFailures: v('consumer.insertFailures'),
          insertRetries: sumOrNull(v('consumer.insertFailures'), v('consumer.insertDataErrors')),
        },
        stored: stored && {
          windowSeconds: STORED_WINDOW_MS / 1000,
          uniqueSpans: stored.unique,
          rows: stored.rows,
          // Rows a background merge has not collapsed yet; queries deduplicate them.
          duplicateRows: stored.rows - stored.unique,
        },
        storage: freshness,
        sloEngine: {
          lastSuccess: v('engine.lastSuccess'),
          telemetryStalenessSeconds: v('engine.staleness'),
          outbox: v('engine.outbox'),
          evaluationErrorsPerSecond: rate('engine.evaluationErrors'),
        },
        alerts: {
          deliveredPerSecond: rate('alerts.delivered'),
          failedPerSecond: rate('alerts.failed'),
        },
      };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/pipeline/throughput',
    tag: 'pipeline',
    summary: 'Spans per second through each stage, per sampling interval (recent history only)',
    handler: async () => {
      const snaps = sampler.snapshots();
      const points = snaps.slice(1).map((b, i) => {
        const a = snaps[i]!;
        return {
          time: new Date(b.at).toISOString(),
          accepted: rateBetween(a, b, 'collector.accepted'),
          exported: rateBetween(a, b, 'collector.sent'),
          consumed: rateBetween(a, b, 'consumer.decoded'),
          persisted: rateBetween(a, b, 'consumer.persisted'),
          deadLettered: rateBetween(a, b, 'consumer.deadLettered'),
          rejected: rateBetween(a, b, 'consumer.rejected'),
        };
      });
      return { unit: 'spans/s', points };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/pipeline/consumer-lag',
    tag: 'pipeline',
    summary: 'Consumer lag (records behind the latest offset) and buffered spans over time',
    handler: async () => ({
      points: sampler.snapshots().map((s) => ({
        time: new Date(s.at).toISOString(),
        lag: s.values['consumer.lag'] ?? null,
        buffered: s.values['consumer.buffered'] ?? null,
        paused: (s.values['consumer.paused'] ?? 0) > 0,
      })),
    }),
  });
}
