import type { Logger } from '@tracepulse/shared';
import { scrape, sum } from './prometheus.js';
import type { Sample } from './prometheus.js';

/**
 * Polls the pipeline components' own Prometheus endpoints and keeps a short
 * history, so the dashboard shows real counters (and rates derived from
 * them) rather than anything estimated. Counters are summed across replicas.
 */
export interface ScrapeTarget {
  component: 'collector' | 'consumer' | 'slo-engine' | 'alert-service';
  url: string;
}

/** Counters and gauges kept per snapshot: [key, metric name, label filter]. */
const TRACKED: Array<[string, string, Record<string, string>?]> = [
  ['collector.accepted', 'otelcol_receiver_accepted_spans'],
  ['collector.refused', 'otelcol_receiver_refused_spans'],
  ['collector.sent', 'otelcol_exporter_sent_spans'],
  ['collector.sendFailed', 'otelcol_exporter_send_failed_spans'],
  ['collector.queueSize', 'otelcol_exporter_queue_size'],
  ['collector.queueCapacity', 'otelcol_exporter_queue_capacity'],
  ['consumer.records', 'consumer_records_received_total'],
  ['consumer.decoded', 'consumer_spans_decoded_total'],
  ['consumer.persisted', 'consumer_spans_persisted_total'],
  ['consumer.rejected', 'consumer_spans_rejected_total'],
  ['consumer.deadLettered', 'consumer_records_dead_lettered_total'],
  ['consumer.duplicatesInBatch', 'consumer_spans_duplicate_in_batch_total'],
  ['consumer.redeliveredSkipped', 'consumer_records_redelivered_skipped_total'],
  ['consumer.insertFailures', 'consumer_insert_batches_total', { outcome: 'failure' }],
  ['consumer.insertDataErrors', 'consumer_insert_batches_total', { outcome: 'data_error' }],
  ['consumer.inserts', 'consumer_insert_batches_total', { outcome: 'success' }],
  ['consumer.lag', 'consumer_lag_records'],
  ['consumer.buffered', 'consumer_buffered_spans'],
  ['consumer.paused', 'consumer_paused'],
  ['consumer.degraded', 'consumer_storage_degraded'],
  ['consumer.rebalances', 'consumer_rebalances_total'],
  ['engine.evaluationErrors', 'slo_engine_evaluation_errors_total'],
  ['engine.lastSuccess', 'slo_engine_last_success_timestamp_seconds'],
  ['engine.staleness', 'slo_engine_telemetry_staleness_seconds'],
  ['engine.outbox', 'slo_engine_alert_outbox_size'],
  ['alerts.delivered', 'alert_service_notifications_total', { outcome: 'delivered' }],
  ['alerts.failed', 'alert_service_notifications_total', { outcome: 'failed' }],
];

const LATENCY_HISTOGRAM = 'consumer_span_ingest_latency_seconds_bucket';

export interface Snapshot {
  at: number;
  values: Record<string, number | null>;
  /** Cumulative ingest-latency histogram buckets: upper bound (s) -> count. */
  latencyBuckets: Array<[number, number]>;
  up: Record<string, boolean>;
}

export class PipelineSampler {
  private readonly history: Snapshot[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly targets: ScrapeTarget[] | (() => Promise<ScrapeTarget[]>),
    private readonly intervalMs: number,
    private readonly logger: Logger,
    private readonly maxSnapshots = 180,
  ) {}

  start(): void {
    void this.sample();
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sample(): Promise<Snapshot> {
    const samples: Sample[] = [];
    const up: Record<string, boolean> = {};
    const targets = typeof this.targets === 'function' ? await this.targets() : this.targets;
    await Promise.all(
      targets.map(async (t) => {
        try {
          samples.push(...(await scrape(t.url)));
          up[t.component] = up[t.component] ?? true;
        } catch (error) {
          up[t.component] = false;
          this.logger.debug({ err: error, target: t.url }, 'scrape failed');
        }
      }),
    );
    const values: Record<string, number | null> = {};
    // Collector releases differ on whether counters carry the _total suffix.
    for (const [key, name, where] of TRACKED)
      values[key] = sum(samples, name, where) ?? sum(samples, `${name}_total`, where);
    const buckets = new Map<number, number>();
    for (const s of samples) {
      if (s.name !== LATENCY_HISTOGRAM) continue;
      const le = s.labels.le === '+Inf' ? Infinity : Number(s.labels.le);
      buckets.set(le, (buckets.get(le) ?? 0) + s.value);
    }
    const snapshot: Snapshot = {
      at: Date.now(),
      values,
      latencyBuckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]),
      up,
    };
    this.history.push(snapshot);
    if (this.history.length > this.maxSnapshots) this.history.shift();
    return snapshot;
  }

  latest(): Snapshot | null {
    return this.history.at(-1) ?? null;
  }

  /** Snapshots in time order, oldest first. */
  snapshots(): Snapshot[] {
    return [...this.history];
  }

  /** Snapshot closest to `ageMs` before the latest one. */
  private baseline(ageMs: number): Snapshot | null {
    const n = this.history.length;
    if (n < 2) return null;
    const latest = this.history[n - 1]!;
    for (let i = n - 2; i >= 0; i--) {
      if (latest.at - this.history[i]!.at >= ageMs) return this.history[i]!;
    }
    return this.history[0]!;
  }

  /** Per-second rate of a counter over roughly `windowMs`. Handles restarts (counter resets). */
  rate(key: string, windowMs = 60_000): number | null {
    const latest = this.latest();
    const base = this.baseline(windowMs);
    if (!latest || !base || base === latest) return null;
    const now = latest.values[key];
    const then = base.values[key];
    if (now === null || now === undefined) return null;
    const delta = then === null || then === undefined || now < then ? now : now - then;
    return delta / ((latest.at - base.at) / 1000);
  }

  /** Quantile of span ingest latency over roughly `windowMs`, from histogram bucket deltas. */
  latencyQuantile(q: number, windowMs = 60_000): number | null {
    const latest = this.latest();
    const base = this.baseline(windowMs);
    if (!latest || latest.latencyBuckets.length === 0) return null;
    const before = new Map(base && base !== latest ? base.latencyBuckets : []);
    const deltas = latest.latencyBuckets.map(
      ([le, count]) => [le, Math.max(0, count - (before.get(le) ?? 0))] as const,
    );
    const total = deltas.at(-1)?.[1] ?? 0;
    if (total === 0) return null;
    const target = q * total;
    let previousLe = 0;
    let previousCount = 0;
    for (const [le, count] of deltas) {
      if (count >= target) {
        if (!Number.isFinite(le)) return previousLe;
        const span = count - previousCount;
        return span === 0 ? le : previousLe + ((le - previousLe) * (target - previousCount)) / span;
      }
      previousLe = le;
      previousCount = count;
    }
    return previousLe;
  }
}
