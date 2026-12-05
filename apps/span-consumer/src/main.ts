import { createClickHouse, insertSpans } from '@tracepulse/clickhouse-client';
import { loadEnv } from '@tracepulse/configuration';
import { createLogger, registerDefaultMetrics } from '@tracepulse/shared';
import { consumerEnvSchema } from './config.js';
import { KafkaIngest } from './kafka.js';
import { IngestProcessor } from './processor.js';
import { buildStatusServer } from './server.js';

const env = loadEnv(consumerEnvSchema);
const logger = createLogger({ service: 'span-consumer', level: env.LOG_LEVEL });
registerDefaultMetrics({ service: 'span-consumer' });

const clickhouse = createClickHouse(env);
const kafka = new KafkaIngest(env, logger);

const processor = new IngestProcessor(
  {
    batchSize: env.CONSUMER_BATCH_SIZE,
    maxBatchWaitMs: env.CONSUMER_MAX_BATCH_WAIT_MS,
    maxConcurrentInserts: env.CONSUMER_MAX_CONCURRENT_INSERTS,
    maxBufferedSpans: env.CONSUMER_MAX_BUFFERED_SPANS,
    retryBaseDelayMs: env.CONSUMER_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: env.CONSUMER_RETRY_MAX_DELAY_MS,
    retryAttempts: env.CONSUMER_DEGRADED_AFTER_ATTEMPTS,
  },
  {
    insert: (spans) => insertSpans(clickhouse, spans),
    deadLetter: (messages) => kafka.deadLetter(messages),
    commit: (points) => kafka.commit(points),
    setPaused: (paused) => kafka.setPaused(paused),
    logger,
  },
);

const server = buildStatusServer({
  ready() {
    const reasons: string[] = [];
    if (!kafka.isConnected()) reasons.push('kafka_disconnected');
    if (processor.stats().degraded) reasons.push('storage_degraded');
    return { ready: reasons.length === 0, reasons };
  },
  stats: () => processor.stats(),
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  // Stop intake first, then flush what is buffered so its offsets can be committed.
  kafka.setPaused(true);
  const drained = await processor.drain(env.CONSUMER_SHUTDOWN_TIMEOUT_MS);
  if (!drained)
    logger.warn('shutdown timeout: unflushed records stay uncommitted and will be redelivered');
  processor.stop();
  await kafka.close();
  await clickhouse.close();
  await server.close();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void shutdown(signal).finally(() => process.exit(0));
  });
}

async function start(): Promise<void> {
  await server.listen({ port: env.PORT, host: env.HOST });
  processor.start();
  await kafka.start({
    onRecord: (record) => processor.enqueue(record),
    onAssignment: (assigned) => processor.onAssignment(assigned),
  });
  logger.info(
    { topic: env.KAFKA_TRACES_TOPIC, group: env.KAFKA_CONSUMER_GROUP, port: env.PORT },
    'span consumer started',
  );
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
