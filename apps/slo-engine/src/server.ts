import { timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AcknowledgeError } from '@tracepulse/alert-rules';
import { metricsRegistry } from '@tracepulse/shared';
import type { SloEngine } from './evaluator.js';

const ackBody = z.object({ by: z.string().min(1).max(64).default('operator') });

/**
 * Internal HTTP surface. Acknowledgement goes through the engine because it
 * owns the incident state machines; the observability API forwards to it.
 */
export function buildEngineServer(
  engine: SloEngine,
  adminToken: string | undefined,
  maxStalenessMs: number,
): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/health', async () => ({ status: 'ok', service: 'slo-engine' }));

  app.get('/ready', async (_request, reply) => {
    const status = engine.status();
    const age = status.evaluatedAt ? Date.now() - Date.parse(status.evaluatedAt) : Infinity;
    const ready = age < maxStalenessMs;
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'not_ready', lastEvaluation: status.evaluatedAt });
  });

  app.get('/status', async () => engine.status());

  app.get('/metrics', async (_request, reply) => {
    reply.header('content-type', metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });

  app.post<{ Params: { incidentId: string } }>(
    '/incidents/:incidentId/acknowledge',
    async (request, reply) => {
      if (!adminToken) return reply.code(404).send({ error: 'acknowledgement is disabled' });
      const expected = Buffer.from(adminToken);
      const provided = Buffer.from(String(request.headers['x-admin-token'] ?? ''));
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const body = ackBody.safeParse(request.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'invalid body' });
      try {
        const state = await engine.acknowledge(request.params.incidentId, body.data.by);
        return {
          incidentId: state.incidentId,
          status: state.status,
          acknowledgedAt: state.acknowledgedAt,
        };
      } catch (error) {
        if (error instanceof AcknowledgeError)
          return reply.code(409).send({ error: error.message });
        if ((error as Error).message === 'unknown incident')
          return reply.code(404).send({ error: 'unknown incident' });
        throw error;
      }
    },
  );

  return app;
}
