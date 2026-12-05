import {
  createClickHouse,
  sloDataSince,
  sloWindowCountsRaw,
  sloWindowCountsRollup,
  telemetryFreshness,
} from '@tracepulse/clickhouse-client';
import { loadEnv } from '@tracepulse/configuration';
import { createLogger, registerDefaultMetrics } from '@tracepulse/shared';
import { loadSloFile } from '@tracepulse/slo-calculator';
import { engineEnvSchema } from './config.js';
import { SloEngine } from './evaluator.js';
import { KafkaAlertPublisher } from './publisher.js';
import { buildEngineServer } from './server.js';
import { ClickHouseEngineStore } from './store.js';

const env = loadEnv(engineEnvSchema);
const logger = createLogger({ service: 'slo-engine', level: env.LOG_LEVEL });
registerDefaultMetrics({ service: 'slo-engine' });

const sloFile = loadSloFile(env.SLO_CONFIG_PATH);
// Queries are bounded server-side as well (max_execution_time).
const clickhouse = createClickHouse(env, { maxExecutionTimeSeconds: 10 });
const publisher = new KafkaAlertPublisher(
  env.KAFKA_BROKERS,
  env.KAFKA_CLIENT_ID,
  env.KAFKA_ALERTS_TOPIC,
  logger,
);

const engine = new SloEngine(
  sloFile,
  {
    queries: {
      raw: (selector, windows, now) => sloWindowCountsRaw(clickhouse, selector, windows, now),
      rollup: (selector, windows, now) => sloWindowCountsRollup(clickhouse, selector, windows, now),
      dataSince: (selector, period, now) => sloDataSince(clickhouse, selector, period, now),
      freshness: (now) => telemetryFreshness(clickhouse, now),
    },
    store: new ClickHouseEngineStore(clickhouse),
    publisher,
    logger,
  },
  {
    rawWindowMaxMs: env.RAW_WINDOW_MAX_MS,
    longWindowCacheMs: env.LONG_WINDOW_CACHE_MS,
    dashboardUrl: env.DASHBOARD_URL,
  },
);

const intervalMs = sloFile.alerting.fastAlert.evaluationIntervalSeconds * 1000;
const server = buildEngineServer(engine, env.ADMIN_TOKEN, intervalMs * 6);

async function start(): Promise<void> {
  await engine.init();
  await server.listen({ port: env.PORT, host: env.HOST });
  engine.start();
  logger.info(
    { slos: sloFile.slos.map((s) => s.name), intervalMs, port: env.PORT },
    'slo engine started',
  );
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down');
    engine.stop();
    void server
      .close()
      .then(() => publisher.close())
      .then(() => clickhouse.close())
      .finally(() => process.exit(0));
  });
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
