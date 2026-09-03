import Fastify from 'fastify';
import { createClickHouse } from '@tracepulse/clickhouse-client';
import { loadEnv } from '@tracepulse/configuration';
import { createLogger, metricsRegistry, registerDefaultMetrics } from '@tracepulse/shared';
import { AlertmanagerChannel } from './channels/alertmanager.js';
import type { Channel } from './channels/channel.js';
import { ConsoleChannel } from './channels/console.js';
import { DiscordChannel } from './channels/discord.js';
import { PagerDutyChannel } from './channels/pagerduty.js';
import { WebhookChannel } from './channels/webhook.js';
import { alertEnvSchema } from './config.js';
import { AlertConsumer } from './consumer.js';
import { ClickHouseDeliveryLog } from './delivery-log.js';
import { Dispatcher } from './dispatcher.js';

const env = loadEnv(alertEnvSchema);
const logger = createLogger({ service: 'alert-service', level: env.LOG_LEVEL });
registerDefaultMetrics({ service: 'alert-service' });

// Channels are enabled by configuration; nothing here needs a third-party account.
const channels: Channel[] = [];
if (env.CONSOLE_NOTIFICATIONS) channels.push(new ConsoleChannel(logger));
if (env.ALERT_WEBHOOK_URL)
  channels.push(new WebhookChannel(env.ALERT_WEBHOOK_URL, env.DELIVERY_TIMEOUT_MS));
if (env.DISCORD_WEBHOOK_URL)
  channels.push(new DiscordChannel(env.DISCORD_WEBHOOK_URL, env.DELIVERY_TIMEOUT_MS));
if (env.PAGERDUTY_ROUTING_KEY) {
  channels.push(
    new PagerDutyChannel(
      env.PAGERDUTY_ROUTING_KEY,
      env.PAGERDUTY_EVENTS_URL,
      env.DELIVERY_TIMEOUT_MS,
    ),
  );
}
if (env.ALERTMANAGER_URL)
  channels.push(new AlertmanagerChannel(env.ALERTMANAGER_URL, env.DELIVERY_TIMEOUT_MS));

const clickhouse = createClickHouse(env);
const shutdown = new AbortController();
const dispatcher = new Dispatcher(
  channels,
  new ClickHouseDeliveryLog(clickhouse),
  {
    maxAttempts: env.DELIVERY_MAX_ATTEMPTS,
    baseDelayMs: env.DELIVERY_RETRY_BASE_MS,
    maxDelayMs: env.DELIVERY_RETRY_MAX_MS,
  },
  logger,
  shutdown.signal,
);
const consumer = new AlertConsumer(
  {
    brokers: env.KAFKA_BROKERS,
    clientId: env.KAFKA_CLIENT_ID,
    groupId: env.KAFKA_ALERT_CONSUMER_GROUP,
    topic: env.KAFKA_ALERTS_TOPIC,
  },
  dispatcher,
  logger,
);

const app = Fastify({ logger: false });
app.get('/health', async () => ({ status: 'ok', service: 'alert-service' }));
app.get('/ready', async (_request, reply) => {
  const ready = consumer.isConnected();
  return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready' });
});
app.get('/status', async () => ({
  channels: channels.map((c) => c.name),
  lastMessageAt: consumer.lastMessageAt ? new Date(consumer.lastMessageAt).toISOString() : null,
}));
app.get('/metrics', async (_request, reply) => {
  reply.header('content-type', metricsRegistry.contentType);
  return metricsRegistry.metrics();
});

async function start(): Promise<void> {
  await app.listen({ port: env.PORT, host: env.HOST });
  await consumer.start();
  logger.info(
    { channels: channels.map((c) => c.name), topic: env.KAFKA_ALERTS_TOPIC },
    'alert service started',
  );
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down');
    shutdown.abort();
    void consumer
      .close()
      .then(() => app.close())
      .then(() => clickhouse.close())
      .finally(() => process.exit(0));
  });
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
