import { timingSafeEqual } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import { createLogger, metricsRegistry, registerDefaultMetrics, sleep } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import { FaultRegistry, faultInputSchema } from './faults.js';
import { httpMetrics } from './metrics.js';

/** Routes that fault injection must never touch. */
const CONTROL_PLANE_PREFIXES = ['/health', '/ready', '/metrics', '/admin'];

export interface ReadinessCheck {
  name: string;
  check: () => Promise<void>;
}

export interface ServiceOptions {
  name: string;
  version: string;
  environment: string;
  logLevel?: string;
  adminToken?: string;
  /** Upper bound for a request body; business payloads are small. */
  bodyLimitBytes?: number;
  readinessChecks?: ReadinessCheck[];
  faults?: FaultRegistry;
  logger?: Logger;
}

export interface Service {
  app: FastifyInstance;
  faults: FaultRegistry;
  logger: Logger;
  /** Hooks run after the HTTP server has closed (e.g. flushing telemetry). */
  onShutdown(hook: () => Promise<void>): void;
  listen(port: number, host: string): Promise<void>;
  shutdown(signal?: string): Promise<void>;
}

export function createService(options: ServiceOptions): Service {
  const logger =
    options.logger ?? createLogger({ service: options.name, level: options.logLevel ?? 'info' });
  const faults = options.faults ?? new FaultRegistry();
  const shutdownHooks: Array<() => Promise<void>> = [];
  let shuttingDown = false;
  registerDefaultMetrics({ service: options.name });

  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    bodyLimit: options.bodyLimitBytes ?? 64 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: 'x-request-id',
    return503OnClosing: true,
  });

  app.addHook('onResponse', async (request, reply) => {
    if (isControlPlane(request.url)) return;
    const route = request.routeOptions.url ?? 'unmatched';
    httpMetrics.requests.inc({
      method: request.method,
      route,
      status_code: String(reply.statusCode),
    });
    httpMetrics.duration.observe(
      { method: request.method, route, status_class: `${Math.floor(reply.statusCode / 100)}xx` },
      reply.elapsedTime / 1000,
    );
    const level = reply.statusCode >= 500 ? 'warn' : 'debug';
    request.log[level](
      {
        method: request.method,
        route: request.routeOptions.url,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });

  app.addHook('onRequest', async (request, reply) => {
    if (isControlPlane(request.url)) return;
    const decision = faults.decide(request.url);
    if (decision.action === 'none') return;
    const kind =
      decision.action === 'delay' ? 'latency' : decision.action === 'hang' ? 'timeout' : 'error';
    httpMetrics.faultsInjected.inc({ kind });
    // Make injected faults visible on the request's trace.
    trace.getActiveSpan()?.setAttributes({ 'fault.injected': true, 'fault.kind': kind });
    if (decision.delayMs > 0) await sleep(decision.delayMs);
    if (decision.action === 'fail') {
      request.log.debug({ faultId: decision.faultId }, 'injected failure');
      return reply
        .code(decision.statusCode)
        .header('x-fault-injected', decision.faultId)
        .send({ error: decision.reason });
    }
    if (decision.action === 'hang') {
      // The hold already happened above; callers with shorter timeouts have given up.
      return reply
        .code(504)
        .header('x-fault-injected', decision.faultId)
        .send({ error: 'timed out (injected)' });
    }
  });

  app.setErrorHandler(
    (error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
      const statusCode = error.statusCode && error.statusCode < 600 ? error.statusCode : 500;
      if (statusCode >= 500) request.log.error({ err: error }, 'unhandled error');
      // Never echo internal error details to callers.
      return reply.code(statusCode).send({
        error: statusCode >= 500 ? 'internal error' : error.message,
      });
    },
  );

  app.get('/metrics', async (_request, reply) => {
    reply.header('content-type', metricsRegistry.contentType);
    return metricsRegistry.metrics();
  });

  app.get('/health', async () => ({
    status: 'ok',
    service: options.name,
    version: options.version,
  }));

  app.get('/ready', async (_request, reply) => {
    if (shuttingDown) return reply.code(503).send({ status: 'shutting_down' });
    const results = await Promise.all(
      (options.readinessChecks ?? []).map(async ({ name, check }) => {
        try {
          await check();
          return { name, ok: true as const };
        } catch (error) {
          return { name, ok: false as const, error: (error as Error).message };
        }
      }),
    );
    const ready = results.every((r) => r.ok);
    return reply
      .code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'not_ready', checks: results });
  });

  if (options.adminToken) registerAdminRoutes(app, faults, options.adminToken);

  const service: Service = {
    app,
    faults,
    logger,
    onShutdown(hook) {
      shutdownHooks.push(hook);
    },
    async listen(port, host) {
      await app.listen({ port, host });
    },
    async shutdown(signal) {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'shutting down');
      await app.close();
      for (const hook of shutdownHooks) {
        try {
          await hook();
        } catch (error) {
          logger.error({ err: error }, 'shutdown hook failed');
        }
      }
    },
  };
  return service;
}

/** Start the service and wire SIGTERM/SIGINT to a graceful shutdown. */
export async function runService(service: Service, port: number, host: string): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void service.shutdown(signal).finally(() => process.exit(0));
    });
  }
  await service.listen(port, host);
}

function registerAdminRoutes(app: FastifyInstance, faults: FaultRegistry, token: string): void {
  const expected = Buffer.from(token);
  const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
    const provided = Buffer.from(String(request.headers['x-admin-token'] ?? ''));
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };

  app.register(
    async (admin) => {
      admin.addHook('onRequest', authorize);
      admin.get('/faults', async () => ({ faults: faults.list() }));
      admin.post('/faults', async (request, reply) => {
        const parsed = faultInputSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: 'invalid fault', issues: z.treeifyError(parsed.error) });
        }
        return reply.code(201).send(faults.add(parsed.data));
      });
      admin.delete<{ Params: { id: string } }>('/faults/:id', async (request, reply) => {
        if (!faults.remove(request.params.id))
          return reply.code(404).send({ error: 'fault not found' });
        return reply.code(204).send();
      });
      admin.delete('/faults', async () => ({ removed: faults.clear() }));
    },
    { prefix: '/admin' },
  );
}

function isControlPlane(url: string): boolean {
  return CONTROL_PLANE_PREFIXES.some(
    (prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`),
  );
}
