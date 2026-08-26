import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, sleep } from '@tracepulse/shared';
import { encodeTracesData, nanos } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import type { CommitPoint } from '../src/offset-tracker.js';
import { IngestProcessor } from '../src/processor.js';
import type { DeadLetter, ProcessorConfig } from '../src/processor.js';

const T = 'telemetry.traces.raw';
const logger = createLogger({ service: 'test', level: 'silent' });

/** One OTLP record holding `count` spans of one trace. */
function otlpRecord(count: number, overrides: Record<string, unknown> = {}): Buffer {
  const traceId = randomBytes(16);
  const startNs = BigInt(Date.now() - 1_000) * 1_000_000n;
  const spans = Array.from({ length: count }, () => ({
    traceId,
    spanId: randomBytes(8),
    name: 'GET /inventory',
    kind: 2,
    startTimeUnixNano: nanos(startNs),
    endTimeUnixNano: nanos(startNs + 5_000_000n),
    ...overrides,
  }));
  return Buffer.from(
    encodeTracesData({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'inventory' } }] },
          scopeSpans: [{ spans }],
        },
      ],
    }),
  );
}

interface Harness {
  processor: IngestProcessor;
  inserted: SpanRecord[][];
  deadLetters: DeadLetter[];
  commits: CommitPoint[][];
  pauses: boolean[];
  insert: (spans: SpanRecord[]) => Promise<void>;
}

const started: IngestProcessor[] = [];

function harness(config: Partial<ProcessorConfig> = {}, insert?: Harness['insert']): Harness {
  const h: Harness = {
    inserted: [],
    deadLetters: [],
    commits: [],
    pauses: [],
    insert: insert ?? (async () => {}),
  } as Harness;
  h.processor = new IngestProcessor(
    {
      batchSize: 10,
      maxBatchWaitMs: 50,
      maxConcurrentInserts: 1,
      maxBufferedSpans: 1_000,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      retryAttempts: 3,
      ...config,
    },
    {
      insert: async (spans) => {
        await h.insert(spans);
        h.inserted.push(spans);
      },
      deadLetter: async (messages) => {
        h.deadLetters.push(...messages);
      },
      commit: async (points) => {
        h.commits.push(points);
      },
      setPaused: (paused) => h.pauses.push(paused),
      logger,
    },
  );
  started.push(h.processor);
  return h;
}

let nextOffset = 0n;
function record(value: Buffer | null, partition = 0, offset = nextOffset++) {
  return { topic: T, partition, offset, leaderEpoch: 0, key: null, value };
}

const lastCommit = (h: Harness, partition = 0) =>
  h.commits
    .flat()
    .filter((c) => c.partition === partition)
    .at(-1)?.offset;

afterEach(() => {
  for (const p of started.splice(0)) p.stop();
  nextOffset = 0n;
});

describe('IngestProcessor', () => {
  it('flushes a full batch and commits the offset after the insert', async () => {
    const h = harness({ batchSize: 4 });
    h.processor.enqueue(record(otlpRecord(2)));
    h.processor.enqueue(record(otlpRecord(2)));
    await h.processor.drain(1_000);
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toHaveLength(4);
    expect(lastCommit(h)).toBe(2n);
  });

  it('flushes a partial batch once it is older than maxBatchWaitMs', async () => {
    const h = harness({ batchSize: 100, maxBatchWaitMs: 30 });
    h.processor.start();
    h.processor.enqueue(record(otlpRecord(3)));
    await sleep(150);
    expect(h.inserted.flat()).toHaveLength(3);
    expect(lastCommit(h)).toBe(1n);
  });

  it('does not commit while ClickHouse is unavailable and commits after it recovers', async () => {
    let failures = 4;
    const h = harness({}, async () => {
      if (failures-- > 0)
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    });
    h.processor.enqueue(record(otlpRecord(1)));
    h.processor.enqueue(record(otlpRecord(1)));
    const drained = h.processor.drain(1_000);
    await sleep(2);
    expect(h.commits).toHaveLength(0);
    expect(await drained).toBe(true);
    expect(h.inserted.flat()).toHaveLength(2);
    expect(lastCommit(h)).toBe(2n);
  });

  it('reports degraded storage after repeated failures and leaves offsets uncommitted on stop', async () => {
    const h = harness({ retryAttempts: 2 }, async () => {
      throw new Error('socket hang up');
    });
    h.processor.enqueue(record(otlpRecord(1)));
    expect(await h.processor.drain(60)).toBe(false);
    expect(h.processor.stats().degraded).toBe(true);
    h.processor.stop();
    await sleep(20);
    expect(h.commits).toHaveLength(0);
  });

  it('dead-letters malformed and empty records and still commits past them', async () => {
    const h = harness();
    h.processor.enqueue(record(Buffer.from([0xff, 0xff, 0xff, 0x0f])));
    h.processor.enqueue(record(null));
    h.processor.enqueue(record(otlpRecord(1)));
    await h.processor.drain(1_000);
    expect(h.deadLetters.map((d) => d.reason).sort()).toEqual(['empty_record', 'malformed_otlp']);
    const malformed = h.deadLetters.find((d) => d.reason === 'malformed_otlp')!;
    expect(malformed.headers['x-source-offset']).toBe('0');
    expect(malformed.value).toEqual(Buffer.from([0xff, 0xff, 0xff, 0x0f]));
    expect(h.inserted.flat()).toHaveLength(1);
    expect(lastCommit(h)).toBe(3n);
  });

  it('dead-letters spans that fail validation and persists the valid ones', async () => {
    const h = harness();
    h.processor.enqueue(record(otlpRecord(2, { name: '' })));
    h.processor.enqueue(record(otlpRecord(1)));
    await h.processor.drain(1_000);
    expect(h.inserted.flat()).toHaveLength(1);
    expect(h.deadLetters).toHaveLength(1);
    expect(h.deadLetters[0]!.reason).toBe('invalid_spans');
    expect(JSON.parse(h.deadLetters[0]!.value.toString()).rejected).toHaveLength(2);
  });

  it('bisects a batch on a ClickHouse data error to dead-letter only the bad span', async () => {
    let poisoned: string | undefined;
    let attempts = 0;
    const h = harness({ batchSize: 8 }, async (spans) => {
      attempts++;
      // The first (full) attempt picks one span that ClickHouse will refuse.
      poisoned ??= spans[5]!.span_id;
      if (spans.some((s) => s.span_id === poisoned)) {
        throw Object.assign(new Error('Cannot parse input'), { code: '27' });
      }
    });
    h.processor.enqueue(record(otlpRecord(8)));
    await h.processor.drain(1_000);
    // 8 -> 4+4 -> 2+2 -> 1+1: seven attempts, never a blind retry of the whole batch.
    expect(attempts).toBe(7);
    expect(poisoned).toBeDefined();
    expect(h.inserted.flat()).toHaveLength(7);
    expect(h.deadLetters).toHaveLength(1);
    expect(h.deadLetters[0]!.reason).toBe('clickhouse_rejected');
    expect(JSON.parse(h.deadLetters[0]!.value.toString()).spans[0].span_id).toBe(poisoned);
    expect(lastCommit(h)).toBe(1n);
  });

  it('drops duplicate spans within one batch', async () => {
    const h = harness({ batchSize: 100 });
    const value = otlpRecord(3);
    h.processor.enqueue(record(value));
    h.processor.enqueue(record(value));
    await h.processor.drain(1_000);
    expect(h.inserted.flat()).toHaveLength(3);
    expect(lastCommit(h)).toBe(2n);
  });

  it('skips offsets redelivered within the same assignment', async () => {
    const h = harness({ batchSize: 100 });
    h.processor.enqueue(record(otlpRecord(1), 0, 0n));
    h.processor.enqueue(record(otlpRecord(1), 0, 0n));
    await h.processor.drain(1_000);
    expect(h.inserted.flat()).toHaveLength(1);
  });

  it('never commits past an earlier batch that is still being inserted', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => (releaseFirst = resolve));
    let calls = 0;
    const h = harness({ batchSize: 1, maxConcurrentInserts: 2 }, async () => {
      if (calls++ === 0) await firstBlocked;
    });
    h.processor.enqueue(record(otlpRecord(1)));
    h.processor.enqueue(record(otlpRecord(1)));
    await sleep(20);
    // The second batch is persisted, but offset 0 is still in flight.
    expect(h.inserted).toHaveLength(1);
    expect(h.commits).toHaveLength(0);
    releaseFirst();
    await h.processor.drain(1_000);
    expect(lastCommit(h)).toBe(2n);
  });

  it('pauses intake when the buffer is full and resumes once it drains', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const h = harness({ batchSize: 5, maxBufferedSpans: 10 }, () => blocked);
    for (let i = 0; i < 2; i++) h.processor.enqueue(record(otlpRecord(5)));
    expect(h.pauses).toEqual([true]);
    expect(h.processor.stats().paused).toBe(true);
    release();
    await h.processor.drain(1_000);
    expect(h.pauses).toEqual([true, false]);
    expect(h.processor.stats().bufferedSpans).toBe(0);
  });

  it('forgets revoked partitions so their late completions are not committed', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const h = harness({ batchSize: 1 }, () => blocked);
    h.processor.enqueue(record(otlpRecord(1), 3, 40n));
    await sleep(5);
    h.processor.onAssignment(new Set());
    release();
    await h.processor.drain(1_000);
    expect(h.commits).toHaveLength(0);
  });
});
