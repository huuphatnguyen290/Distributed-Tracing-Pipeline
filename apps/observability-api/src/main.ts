import { resolve4 } from 'node:dns/promises';
import { createClickHouse } from '@tracepulse/clickhouse-client';
import { loadEnv } from '@tracepulse/configuration';
import { createLogger } from '@tracepulse/shared';
import { createAnalytics } from './analytics.js';
import { buildApp } from './app.js';
import { apiEnvSchema } from './config.js';
import { PipelineSampler } from './pipeline-sampler.js';
import type { ScrapeTarget } from './pipeline-sampler.js';
import { TrafficGenerator, gatewaySender } from './traffic.js';
import { createUpstream } from './upstream.js';

const env = loadEnv(apiEnvSchema);
const logger = createLogger({ service: 'observability-api', level: env.LOG_LEVEL });

const clickhouse = createClickHouse(env, { maxExecutionTimeSeconds: env.QUERY_TIMEOUT_SECONDS });
const consumerUrls = env.SPAN_CONSUMER_URLS.split(',')
  .map((u) => u.trim())
  .filter(Boolean);

const resolveConsumers = async () => {
  if (!env.SPAN_CONSUMER_DISCOVERY) return consumerUrls;
  try {
    const addresses = await resolve4(env.SPAN_CONSUMER_DISCOVERY);
    return [...new Set(addresses)].sort().map((address) => `http://${address}:4100`);
  } catch (error) {
    logger.debug({ err: error }, 'span consumer DNS discovery failed');
    return consumerUrls;
  }
};

const targets = async (): Promise<ScrapeTarget[]> => [
  { component: 'collector', url: env.COLLECTOR_METRICS_URL },
  ...(await resolveConsumers()).map((url) => ({
    component: 'consumer' as const,
    url: `${url}/metrics`,
  })),
  { component: 'slo-engine', url: `${env.SLO_ENGINE_URL}/metrics` },
  { component: 'alert-service', url: `${env.ALERT_SERVICE_URL}/metrics` },
];
const sampler = new PipelineSampler(targets, env.PIPELINE_SAMPLE_INTERVAL_MS, logger);
const traffic = new TrafficGenerator(gatewaySender(env.GATEWAY_URL));

const app = buildApp(
  {
    analytics: createAnalytics(clickhouse),
    upstream: createUpstream({
      engineUrl: env.SLO_ENGINE_URL,
      consumerUrls: resolveConsumers,
      serviceAdminUrls: env.SERVICE_ADMIN_URLS,
      ...(env.ADMIN_TOKEN && { adminToken: env.ADMIN_TOKEN }),
    }),
    sampler,
    traffic,
    benchmarksDir: env.BENCHMARK_RESULTS_DIR,
    logger,
  },
  {
    ...(env.API_TOKEN && { apiToken: env.API_TOKEN }),
    demoControlsEnabled: env.DEMO_CONTROLS_ENABLED,
  },
);

async function start(): Promise<void> {
  sampler.start();
  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info(
    { port: env.PORT, demoControls: env.DEMO_CONTROLS_ENABLED, auth: Boolean(env.API_TOKEN) },
    'observability api started',
  );
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down');
    sampler.stop();
    traffic.stop();
    void app
      .close()
      .then(() => clickhouse.close())
      .finally(() => process.exit(0));
  });
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
