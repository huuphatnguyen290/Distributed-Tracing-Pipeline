import { Counter, Gauge, Histogram } from 'prom-client';
import { metricsRegistry } from '@tracepulse/shared';

const registers = [metricsRegistry];

/**
 * Consumer metrics. Kafka records and spans are counted separately because
 * one OTLP record carries many spans. Labels stay low-cardinality (topic,
 * partition, reason) - never trace or span IDs.
 */
export const consumerMetrics = {
  recordsReceived: new Counter({
    name: 'consumer_records_received_total',
    help: 'Kafka records received',
    labelNames: ['topic'] as const,
    registers,
  }),
  recordsSkipped: new Counter({
    name: 'consumer_records_redelivered_skipped_total',
    help: 'Records skipped because their offset was already being processed in this assignment',
    registers,
  }),
  recordsDeadLettered: new Counter({
    name: 'consumer_records_dead_lettered_total',
    help: 'Kafka records sent to the dead-letter topic',
    labelNames: ['reason'] as const,
    registers,
  }),
  spansDecoded: new Counter({
    name: 'consumer_spans_decoded_total',
    help: 'Spans decoded from OTLP records',
    registers,
  }),
  spansRejected: new Counter({
    name: 'consumer_spans_rejected_total',
    help: 'Spans that failed validation (dead-lettered, not persisted)',
    labelNames: ['reason'] as const,
    registers,
  }),
  spansDuplicateInBatch: new Counter({
    name: 'consumer_spans_duplicate_in_batch_total',
    help: 'Spans dropped because the same (trace_id, span_id) was already in the batch',
    registers,
  }),
  spansPersisted: new Counter({
    name: 'consumer_spans_persisted_total',
    help: 'Span rows acknowledged by ClickHouse (includes cross-batch redeliveries)',
    registers,
  }),
  insertBatches: new Counter({
    name: 'consumer_insert_batches_total',
    help: 'ClickHouse insert attempts by outcome',
    labelNames: ['outcome'] as const,
    registers,
  }),
  insertDuration: new Histogram({
    name: 'consumer_insert_duration_seconds',
    help: 'Duration of successful ClickHouse batch inserts',
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers,
  }),
  batchSize: new Histogram({
    name: 'consumer_batch_spans',
    help: 'Spans per flushed batch',
    buckets: [1, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
    registers,
  }),
  endToEndLatency: new Histogram({
    name: 'consumer_span_ingest_latency_seconds',
    help: 'Span end time to ClickHouse acknowledgment',
    buckets: [0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 30, 60, 300],
    registers,
  }),
  bufferedSpans: new Gauge({
    name: 'consumer_buffered_spans',
    help: 'Spans waiting in memory',
    registers,
  }),
  inflightBatches: new Gauge({
    name: 'consumer_inflight_batches',
    help: 'Batches being inserted',
    registers,
  }),
  paused: new Gauge({
    name: 'consumer_paused',
    help: '1 while intake is paused for backpressure',
    registers,
  }),
  degraded: new Gauge({
    name: 'consumer_storage_degraded',
    help: '1 while ClickHouse inserts keep failing (data stays in Kafka)',
    registers,
  }),
  commits: new Counter({
    name: 'consumer_offset_commits_total',
    help: 'Offset commit attempts by outcome',
    labelNames: ['outcome'] as const,
    registers,
  }),
  committedOffset: new Gauge({
    name: 'consumer_committed_offset',
    help: 'Last committed offset per partition',
    labelNames: ['topic', 'partition'] as const,
    registers,
  }),
  lag: new Gauge({
    name: 'consumer_lag_records',
    help: 'Records between the committed offset and the log end, per partition',
    labelNames: ['topic', 'partition'] as const,
    registers,
  }),
  rebalances: new Counter({
    name: 'consumer_rebalances_total',
    help: 'Consumer group rebalances',
    registers,
  }),
};
