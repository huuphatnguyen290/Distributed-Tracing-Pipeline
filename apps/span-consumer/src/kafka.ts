import { Consumer, Producer, stringSerializers } from '@platformatic/kafka';
import type { MessagesStream } from '@platformatic/kafka';
import type { Logger } from '@tracepulse/shared';
import type { ConsumerEnv } from './config.js';
import { consumerMetrics as m } from './metrics.js';
import { partitionId } from './offset-tracker.js';
import type { CommitPoint } from './offset-tracker.js';
import type { DeadLetter, IncomingRecord } from './processor.js';

export interface KafkaHandlers {
  onRecord(record: IncomingRecord): void;
  onAssignment(assigned: ReadonlySet<string>): void;
}

/**
 * Consumer group member plus a dead-letter producer. Offsets are never
 * autocommitted: the processor commits explicitly once data is persisted.
 */
export class KafkaIngest {
  readonly consumer: Consumer<Buffer, Buffer, Buffer, Buffer>;
  private readonly producer: Producer<string, Buffer, string, string>;
  private stream: MessagesStream<Buffer, Buffer, Buffer, Buffer> | undefined;
  private lagTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly env: ConsumerEnv,
    private readonly logger: Logger,
  ) {
    const base = { bootstrapBrokers: env.KAFKA_BROKERS, retries: 5, retryDelay: 500 };
    this.consumer = new Consumer({
      ...base,
      clientId: `${env.KAFKA_CLIENT_ID}-span-consumer`,
      groupId: env.KAFKA_CONSUMER_GROUP,
      autocommit: false,
      sessionTimeout: 30_000,
      heartbeatInterval: 3_000,
      maxWaitTime: 500,
      maxBytes: 16 * 1024 * 1024,
    });
    this.producer = new Producer({
      ...base,
      clientId: `${env.KAFKA_CLIENT_ID}-span-consumer-dlq`,
      idempotent: true,
      acks: -1,
      serializers: { ...stringSerializers, value: (v?: Buffer) => v },
    });
  }

  async start(handlers: KafkaHandlers): Promise<void> {
    this.consumer.on(
      'consumer:group:join',
      (payload: { assignments?: Array<{ topic: string; partitions: number[] }> }) => {
        m.rebalances.inc();
        const assigned = new Set<string>();
        for (const a of payload.assignments ?? []) {
          for (const p of a.partitions) assigned.add(partitionId(a.topic, p));
        }
        this.logger.info({ partitions: [...assigned] }, 'partitions assigned');
        handlers.onAssignment(assigned);
      },
    );

    this.stream = await this.consumer.consume({
      topics: [this.env.KAFKA_TRACES_TOPIC],
      mode: 'committed',
      fallbackMode: this.env.KAFKA_START_FROM,
      autocommit: false,
    });
    this.stream.on('data', (message) => {
      handlers.onRecord({
        topic: message.topic,
        partition: message.partition,
        offset: message.offset,
        leaderEpoch: message.leaderEpoch,
        key: message.key,
        value: message.value,
      });
    });
    this.stream.on('error', (error) => this.logger.error({ err: error }, 'kafka stream error'));

    this.lagTimer = setInterval(() => void this.recordLag(), this.env.CONSUMER_LAG_INTERVAL_MS);
    this.lagTimer.unref();
  }

  setPaused(paused: boolean): void {
    if (!this.stream) return;
    if (paused) this.stream.pause();
    else this.stream.resume();
    this.logger.info({ paused }, paused ? 'intake paused (backpressure)' : 'intake resumed');
  }

  async commit(points: CommitPoint[]): Promise<void> {
    await this.consumer.commit({
      offsets: points.map((p) => ({
        topic: p.topic,
        partition: p.partition,
        offset: p.offset,
        leaderEpoch: p.leaderEpoch,
      })),
    });
  }

  async deadLetter(messages: DeadLetter[]): Promise<void> {
    await this.producer.send({
      messages: messages.map((dl) => ({
        topic: this.env.KAFKA_DLQ_TOPIC,
        ...(dl.key !== null && { key: dl.key }),
        value: dl.value,
        headers: { ...dl.headers, 'x-dlq-reason': dl.reason },
      })),
    });
  }

  isConnected(): boolean {
    return this.stream?.isConnected() ?? false;
  }

  async close(): Promise<void> {
    if (this.lagTimer) clearInterval(this.lagTimer);
    await this.stream?.close().catch(() => {});
    await this.consumer.close().catch(() => {});
    await this.producer.close().catch(() => {});
  }

  private async recordLag(): Promise<void> {
    try {
      const lag = await this.consumer.getLag({ topics: [this.env.KAFKA_TRACES_TOPIC] });
      for (const [topic, partitions] of lag) {
        partitions.forEach((value, partition) => {
          // -1 marks partitions not assigned to this member.
          if (value >= 0n) m.lag.set({ topic, partition: String(partition) }, Number(value));
        });
      }
    } catch (error) {
      this.logger.debug({ err: error }, 'lag lookup failed');
    }
  }
}
