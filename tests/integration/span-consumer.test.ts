import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Consumer, Producer, stringSerializers } from '@platformatic/kafka';
import { insertSpans } from '@tracepulse/clickhouse-client';
import { createLogger, sleep } from '@tracepulse/shared';
import { encodeTracesData, nanos } from '@tracepulse/span-schema';
import { consumerEnvSchema } from '../../apps/span-consumer/src/config.js';
import { KafkaIngest } from '../../apps/span-consumer/src/kafka.js';
import { IngestProcessor } from '../../apps/span-consumer/src/processor.js';
import { queryRows, startClickHouse } from '../support/clickhouse.js';
import type { ClickHouseHarness } from '../support/clickhouse.js';
import { startKafka } from '../support/kafka.js';
import type { KafkaHarness } from '../support/kafka.js';

const RAW = 'telemetry.traces.raw';
const DLQ = 'telemetry.traces.dlq';
const PARTITIONS = 3;
const logger = createLogger({ service: 'span-consumer-test', level: 'silent' });

let ch: ClickHouseHarness;
let kafka: KafkaHarness;

beforeAll(async () => {
  [ch, kafka] = await Promise.all([startClickHouse(), startKafka()]);
  await kafka.createTopic(RAW, PARTITIONS);
  await kafka.createTopic(DLQ, 1);
});

afterAll(async () => {
  await Promise.all([ch?.stop(), kafka?.stop()]);
});

/** A trace of `spans` spans encoded the way the collector's Kafka exporter writes it. */
function traceRecord(spans: number): { key: string; value: Buffer } {
  const traceId = randomBytes(16);
  const root = randomBytes(8);
  const startNs = BigInt(Date.now() - 2_000) * 1_000_000n;
  const list = Array.from({ length: spans }, (_, i) => ({
    traceId,
    spanId: i === 0 ? root : randomBytes(8),
    parentSpanId: i === 0 ? undefined : root,
    name: i === 0 ? 'POST /api/checkout' : 'SELECT inventory',
    kind: i === 0 ? 2 : 3,
    startTimeUnixNano: nanos(startNs + BigInt(i) * 1_000_000n),
    endTimeUnixNano: nanos(startNs + 50_000_000n),
  }));
  const value = encodeTracesData({
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'api-gateway' } }],
        },
        scopeSpans: [{ scope: { name: 'test' }, spans: list }],
      },
    ],
  });
  return { key: traceId.toString('hex'), value: Buffer.from(value) };
}

async function produce(messages: Array<{ key: string; value: Buffer }>): Promise<void> {
  const producer = new Producer({
    clientId: 'test-producer',
    bootstrapBrokers: [kafka.bootstrap],
    serializers: { ...stringSerializers, value: (v?: Buffer) => v },
  });
  try {
    await producer.send({ messages: messages.map((m) => ({ topic: RAW, ...m })), acks: -1 });
  } finally {
    await producer.close();
  }
}

/** Run the real consumer (Kafka wiring + processor + ClickHouse inserts) for one group. */
async function startConsumer(
  group: string,
  insert = (spans: Parameters<typeof insertSpans>[1]) => insertSpans(ch.client, spans),
) {
  const env = consumerEnvSchema.parse({
    KAFKA_BROKERS: kafka.bootstrap,
    KAFKA_CONSUMER_GROUP: group,
    CONSUMER_BATCH_SIZE: '50',
    CONSUMER_MAX_BATCH_WAIT_MS: '100',
    CONSUMER_RETRY_BASE_DELAY_MS: '20',
    CONSUMER_RETRY_MAX_DELAY_MS: '200',
  });
  const ingest = new KafkaIngest(env, logger);
  const processor = new IngestProcessor(
    {
      batchSize: env.CONSUMER_BATCH_SIZE,
      maxBatchWaitMs: env.CONSUMER_MAX_BATCH_WAIT_MS,
      maxConcurrentInserts: 2,
      maxBufferedSpans: 1_000,
      retryBaseDelayMs: env.CONSUMER_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: env.CONSUMER_RETRY_MAX_DELAY_MS,
      retryAttempts: 3,
    },
    {
      insert,
      deadLetter: (messages) => ingest.deadLetter(messages),
      commit: (points) => ingest.commit(points),
      setPaused: (paused) => ingest.setPaused(paused),
      logger,
    },
  );
  processor.start();
  await ingest.start({
    onRecord: (record) => processor.enqueue(record),
    onAssignment: (assigned) => processor.onAssignment(assigned),
  });
  return {
    ingest,
    processor,
    async stop() {
      ingest.setPaused(true);
      await processor.drain(5_000);
      processor.stop();
      await ingest.close();
    },
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error('condition not met in time');
}

const spanCount = async (final = true) =>
  Number(
    (
      await queryRows<{ c: string }>(
        ch.client,
        `SELECT count() AS c FROM trace_spans${final ? ' FINAL' : ''}`,
      )
    )[0]!.c,
  );

async function committedOffsets(group: string): Promise<bigint[]> {
  const consumer = new Consumer({
    clientId: 'test-offsets',
    groupId: group,
    bootstrapBrokers: [kafka.bootstrap],
  });
  try {
    const committed = await consumer.listCommittedOffsets({
      topics: [{ topic: RAW, partitions: [...Array(PARTITIONS).keys()] }],
    });
    return committed.get(RAW) ?? [];
  } finally {
    await consumer.close();
  }
}

async function logEndOffsets(): Promise<bigint[]> {
  const consumer = new Consumer({
    clientId: 'test-offsets',
    groupId: 'test-offsets',
    bootstrapBrokers: [kafka.bootstrap],
  });
  try {
    return (await consumer.listOffsets({ topics: [RAW] })).get(RAW) ?? [];
  } finally {
    await consumer.close();
  }
}

describe('span consumer: Kafka -> ClickHouse', () => {
  const traces = Array.from({ length: 30 }, () => traceRecord(4));

  it('persists every span, dead-letters malformed records and commits to the log end', async () => {
    await produce([...traces, { key: 'garbage', value: Buffer.from([0xff, 0xff, 0xff, 0x0f]) }]);
    const consumer = await startConsumer('span-consumer-it');
    try {
      await waitFor(async () => (await spanCount()) === 120);
      await waitFor(async () => {
        const [committed, end] = await Promise.all([
          committedOffsets('span-consumer-it'),
          logEndOffsets(),
        ]);
        return committed.length === PARTITIONS && committed.every((o, i) => o === end[i]);
      });
    } finally {
      await consumer.stop();
    }

    const dlqConsumer = new Consumer({
      clientId: 'test-dlq',
      groupId: 'dlq-reader',
      bootstrapBrokers: [kafka.bootstrap],
    });
    const stream = await dlqConsumer.consume({
      topics: [DLQ],
      mode: 'earliest',
      autocommit: false,
    });
    const reasons: string[] = [];
    stream.on('data', (message) => {
      const header = [...message.headers].find(([k]) => k.toString() === 'x-dlq-reason');
      reasons.push(header?.[1].toString() ?? '');
    });
    await waitFor(async () => reasons.length >= 1, 30_000);
    await stream.close();
    await dlqConsumer.close();
    expect(reasons).toEqual(['malformed_otlp']);
  });

  it('keeps one row per span when the same records are consumed again', async () => {
    // A second group replays the whole topic from the start: every span is
    // inserted twice, and ReplacingMergeTree keeps a single logical row.
    const replay = await startConsumer('span-consumer-replay');
    try {
      await waitFor(
        async () => (await spanCount(false)) >= 240 || (await spanCount()) === 120,
        60_000,
      );
      await waitFor(async () => {
        const [committed, end] = await Promise.all([
          committedOffsets('span-consumer-replay'),
          logEndOffsets(),
        ]);
        return committed.length === PARTITIONS && committed.every((o, i) => o === end[i]);
      });
    } finally {
      await replay.stop();
    }
    expect(await spanCount()).toBe(120);
  });

  it('holds offsets while ClickHouse is down and catches up when it returns', async () => {
    let available = false;
    let failedAttempts = 0;
    const consumer = await startConsumer('span-consumer-it', async (spans) => {
      if (!available) {
        failedAttempts++;
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      await insertSpans(ch.client, spans);
    });
    try {
      const before = await committedOffsets('span-consumer-it');
      await produce(Array.from({ length: 5 }, () => traceRecord(2)));
      await waitFor(async () => failedAttempts >= 3);
      expect(consumer.processor.stats().degraded).toBe(true);
      expect(await committedOffsets('span-consumer-it')).toEqual(before);

      available = true;
      await waitFor(async () => (await spanCount()) === 130);
      await waitFor(async () => {
        const [committed, end] = await Promise.all([
          committedOffsets('span-consumer-it'),
          logEndOffsets(),
        ]);
        return committed.every((o, i) => o === end[i]);
      });
      expect(consumer.processor.stats().degraded).toBe(false);
    } finally {
      await consumer.stop();
    }
  });
});
