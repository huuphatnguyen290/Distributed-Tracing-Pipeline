import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { metricsRegistry } from '@tracepulse/shared';

export interface StatusSource {
  /** Kafka connected and storage not degraded. */
  ready(): { ready: boolean; reasons: string[] };
  stats(): Record<string, unknown>;
}

/** Health, readiness, Prometheus metrics and a JSON status page for operators. */
export function buildStatusServer(source: StatusSource): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/health', async () => ({ status: 'ok', service: 'span-consumer' }));

  app.get('/ready', async (_request, reply) => {
    const { ready, reasons } = source.ready();
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', reasons });
  });

  app.get('/status', async () => source.stats());

  app.get('/metrics', async (_request, reply) => {
    reply.header('content-type', metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });

  return app;
}
