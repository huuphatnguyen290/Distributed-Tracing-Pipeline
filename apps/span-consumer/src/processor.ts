import { backoffDelay, errorMessage, sleep } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import { OtlpDecodeError, decodeTracesData, normalizeTracesData } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import { isDataError } from './insert-errors.js';
import { consumerMetrics as m } from './metrics.js';
import { OffsetTracker, partitionId } from './offset-tracker.js';
import type { CommitPoint } from './offset-tracker.js';

export interface IncomingRecord {
  topic: string;
  partition: number;
  offset: bigint;
  leaderEpoch: number;
  key?: Buffer | null;
  value: Buffer | null;
}

export interface DeadLetter {
  key: string | null;
  value: Buffer;
  reason: string;
  headers: Record<string, string>;
}

export interface ProcessorConfig {
  /** Flush when a batch holds this many spans... */
  batchSize: number;
  /** ...or when its oldest record has waited this long. */
  maxBatchWaitMs: number;
  maxConcurrentInserts: number;
  /** Pause intake once this many decoded spans are held in memory. */
  maxBufferedSpans: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  /** Failed attempts before the consumer reports storage as degraded. Retries continue. */
  retryAttempts: number;
}

export interface ProcessorDeps {
  insert(spans: SpanRecord[]): Promise<void>;
  deadLetter(messages: DeadLetter[]): Promise<void>;
  commit(points: CommitPoint[]): Promise<void>;
  setPaused(paused: boolean): void;
  logger: Logger;
  /** Test hook: runs after spans are persisted and before offsets are committed. */
  afterPersist?: () => void;
  now?: () => number;
}

interface Batch {
  spans: SpanRecord[];
  keys: Set<string>;
  offsets: Map<string, { topic: string; partition: number; offsets: bigint[] }>;
  deadLetters: DeadLetter[];
  createdAt: number;
}

class StoppedError extends Error {}

/**
 * Turns Kafka records into persisted spans with at-least-once semantics:
 * offsets are committed only after every span (and dead letter) from those
 * records has been acknowledged, and only across contiguous offsets.
 */
export class IngestProcessor {
  private readonly tracker = new OffsetTracker();
  private readonly now: () => number;
  private current: Batch | null = null;
  private readonly sealed: Batch[] = [];
  private buffered = 0;
  private inflight = 0;
  private paused = false;
  private stopping = false;
  private failedAttempts = 0;
  private timer: NodeJS.Timeout | undefined;
  private commitChain: Promise<void> = Promise.resolve();
  private idleWaiters: Array<() => void> = [];
  lastPersistAt: number | null = null;
  lastError: string | null = null;

  constructor(
    private readonly config: ProcessorConfig,
    private readonly deps: ProcessorDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    const tick = Math.max(20, Math.min(100, Math.floor(this.config.maxBatchWaitMs / 4)));
    this.timer = setInterval(() => this.flushIfDue(), tick);
    this.timer.unref();
  }

  /** Accept one Kafka record. Synchronous: decoding is cheap relative to I/O. */
  enqueue(record: IncomingRecord): void {
    m.recordsReceived.inc({ topic: record.topic });
    if (!this.tracker.track(record.topic, record.partition, record.offset, record.leaderEpoch)) {
      m.recordsSkipped.inc();
      return;
    }
    const batch = (this.current ??= this.newBatch());
    const group = batch.offsets.get(partitionId(record.topic, record.partition)) ?? {
      topic: record.topic,
      partition: record.partition,
      offsets: [],
    };
    group.offsets.push(record.offset);
    batch.offsets.set(partitionId(record.topic, record.partition), group);

    const source = {
      'x-source-topic': record.topic,
      'x-source-partition': String(record.partition),
      'x-source-offset': record.offset.toString(),
    };
    const key = record.key ? record.key.toString() : null;

    if (!record.value || record.value.length === 0) {
      batch.deadLetters.push({
        key,
        value: Buffer.alloc(0),
        reason: 'empty_record',
        headers: source,
      });
    } else {
      try {
        const { spans, rejected } = normalizeTracesData(decodeTracesData(record.value), this.now());
        m.spansDecoded.inc(spans.length + rejected.length);
        for (const span of spans) {
          const id = `${span.trace_id}${span.span_id}`;
          if (batch.keys.has(id)) {
            m.spansDuplicateInBatch.inc();
            continue;
          }
          batch.keys.add(id);
          batch.spans.push(span);
          this.buffered++;
        }
        if (rejected.length > 0) {
          for (const r of rejected) m.spansRejected.inc({ reason: r.reason });
          batch.deadLetters.push({
            key,
            value: Buffer.from(JSON.stringify({ reason: 'invalid_spans', rejected })),
            reason: 'invalid_spans',
            headers: source,
          });
        }
      } catch (error) {
        if (!(error instanceof OtlpDecodeError)) throw error;
        // Keep the original bytes so the record can be inspected or replayed.
        batch.deadLetters.push({
          key,
          value: record.value,
          reason: 'malformed_otlp',
          headers: source,
        });
      }
    }

    m.bufferedSpans.set(this.buffered);
    if (batch.spans.length >= this.config.batchSize) this.seal();
    this.updatePause();
  }

  /** The consumer group assignment changed: forget revoked partitions. */
  onAssignment(assigned: ReadonlySet<string>): void {
    const dropped = this.tracker.retainOnly(assigned);
    if (dropped.length > 0) this.deps.logger.info({ dropped }, 'partitions revoked');
  }

  /** Flush everything buffered and wait for it to persist (graceful shutdown). */
  async drain(timeoutMs: number): Promise<boolean> {
    this.seal();
    const idle = new Promise<void>((resolve) => {
      if (this.inflight === 0 && this.sealed.length === 0) resolve();
      else this.idleWaiters.push(resolve);
    });
    const finished = await Promise.race([
      idle.then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    await this.commitChain;
    return finished;
  }

  /** Stop retrying; anything not yet persisted is left uncommitted in Kafka. */
  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
  }

  stats() {
    return {
      bufferedSpans: this.buffered,
      sealedBatches: this.sealed.length,
      inflightBatches: this.inflight,
      paused: this.paused,
      degraded: this.failedAttempts >= this.config.retryAttempts,
      pendingRecords: this.tracker.pendingCount(),
      partitions: this.tracker.snapshot(),
      lastPersistAt: this.lastPersistAt ? new Date(this.lastPersistAt).toISOString() : null,
      lastError: this.lastError,
    };
  }

  private newBatch(): Batch {
    return {
      spans: [],
      keys: new Set(),
      offsets: new Map(),
      deadLetters: [],
      createdAt: this.now(),
    };
  }

  private flushIfDue(): void {
    if (this.current && this.now() - this.current.createdAt >= this.config.maxBatchWaitMs)
      this.seal();
  }

  private seal(): void {
    if (!this.current) return;
    const batch = this.current;
    this.current = null;
    if (batch.offsets.size === 0) return;
    this.sealed.push(batch);
    this.pump();
  }

  private pump(): void {
    while (this.inflight < this.config.maxConcurrentInserts && this.sealed.length > 0) {
      const batch = this.sealed.shift()!;
      this.inflight++;
      m.inflightBatches.set(this.inflight);
      void this.process(batch).finally(() => {
        this.inflight--;
        m.inflightBatches.set(this.inflight);
        this.buffered -= batch.spans.length;
        m.bufferedSpans.set(this.buffered);
        this.updatePause();
        this.pump();
        if (this.inflight === 0 && this.sealed.length === 0) {
          for (const resolve of this.idleWaiters.splice(0)) resolve();
        }
      });
    }
    this.updatePause();
  }

  private async process(batch: Batch): Promise<void> {
    try {
      if (batch.spans.length > 0) {
        m.batchSize.observe(batch.spans.length);
        const rejectedByStorage = await this.withRetry('insert', () =>
          this.insertIsolating(batch.spans),
        );
        const persisted = batch.spans.length - rejectedByStorage.length;
        m.spansPersisted.inc(persisted);
        this.observeLatency(batch.spans);
        if (rejectedByStorage.length > 0) {
          batch.deadLetters.push({
            key: null,
            value: Buffer.from(
              JSON.stringify({ reason: 'clickhouse_rejected', spans: rejectedByStorage }),
            ),
            reason: 'clickhouse_rejected',
            headers: {},
          });
        }
      }
      if (batch.deadLetters.length > 0) {
        await this.withRetry('dead-letter', () => this.deps.deadLetter(batch.deadLetters));
        for (const dl of batch.deadLetters) m.recordsDeadLettered.inc({ reason: dl.reason });
      }
    } catch (error) {
      if (error instanceof StoppedError) return; // shutting down: leave offsets uncommitted
      throw error;
    }

    this.lastPersistAt = this.now();
    this.deps.afterPersist?.();

    for (const group of batch.offsets.values()) {
      this.tracker.complete(group.topic, group.partition, group.offsets);
    }
    const points = this.tracker.collectCommits();
    if (points.length > 0) {
      // Serialize commits so a lower offset can never land after a higher one.
      this.commitChain = this.commitChain.then(async () => {
        try {
          await this.deps.commit(points);
          m.commits.inc({ outcome: 'success' });
          for (const p of points) {
            m.committedOffset.set(
              { topic: p.topic, partition: String(p.partition) },
              Number(p.offset),
            );
          }
        } catch (error) {
          // Safe to ignore: the records are persisted; a redelivery only creates duplicates.
          m.commits.inc({ outcome: 'failure' });
          this.deps.logger.warn({ err: error }, 'offset commit failed; records may be redelivered');
        }
      });
    }
  }

  /** Insert; on a data error bisect the batch and return only the spans ClickHouse rejects. */
  private async insertIsolating(spans: SpanRecord[]): Promise<SpanRecord[]> {
    const started = this.now();
    try {
      await this.deps.insert(spans);
      m.insertBatches.inc({ outcome: 'success' });
      m.insertDuration.observe((this.now() - started) / 1000);
      return [];
    } catch (error) {
      if (!isDataError(error)) throw error;
      m.insertBatches.inc({ outcome: 'data_error' });
      if (spans.length === 1) return spans;
      const middle = Math.ceil(spans.length / 2);
      const left = await this.insertIsolating(spans.slice(0, middle));
      const right = await this.insertIsolating(spans.slice(middle));
      return [...left, ...right];
    }
  }

  /**
   * Retry availability failures with capped exponential backoff for as long as
   * it takes: the data is safe in Kafka, so the right response to an outage
   * is to wait (with intake paused), not to drop or commit.
   */
  private async withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      if (this.stopping) throw new StoppedError();
      try {
        const result = await fn();
        if (this.failedAttempts > 0) this.deps.logger.info({ what }, 'storage recovered');
        this.failedAttempts = 0;
        this.lastError = null;
        m.degraded.set(0);
        return result;
      } catch (error) {
        this.failedAttempts++;
        this.lastError = errorMessage(error);
        if (what === 'insert') m.insertBatches.inc({ outcome: 'failure' });
        const degraded = this.failedAttempts >= this.config.retryAttempts;
        m.degraded.set(degraded ? 1 : 0);
        const delay = backoffDelay(
          attempt,
          this.config.retryBaseDelayMs,
          this.config.retryMaxDelayMs,
          0.3,
        );
        const log = degraded
          ? this.deps.logger.error.bind(this.deps.logger)
          : this.deps.logger.warn.bind(this.deps.logger);
        log({ what, attempt, delayMs: delay, err: this.lastError }, `${what} failed, retrying`);
        await sleep(delay);
      }
    }
  }

  private updatePause(): void {
    const shouldPause =
      this.buffered >= this.config.maxBufferedSpans ||
      this.sealed.length >= this.config.maxConcurrentInserts;
    const canResume =
      this.buffered <= this.config.maxBufferedSpans / 2 &&
      this.sealed.length < this.config.maxConcurrentInserts;
    if (!this.paused && shouldPause) {
      this.paused = true;
      m.paused.set(1);
      this.deps.setPaused(true);
    } else if (this.paused && canResume) {
      this.paused = false;
      m.paused.set(0);
      this.deps.setPaused(false);
    }
  }

  private observeLatency(spans: SpanRecord[]): void {
    const nowMs = this.now();
    for (const span of spans) {
      const endMs = Date.parse(`${span.end_time.slice(0, 10)}T${span.end_time.slice(11, 23)}Z`);
      if (Number.isFinite(endMs)) m.endToEndLatency.observe(Math.max(0, nowMs - endMs) / 1000);
    }
  }
}
