import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { QueryRangeError } from '@tracepulse/clickhouse-client';
import { HttpError, RouteRegistry } from './openapi.js';
import type { ApiAccess } from './openapi.js';
import { registerBenchmarkRoutes } from './routes/benchmarks.js';
import { registerDemoRoutes } from './routes/demo.js';
import type { ApiDeps } from './routes/deps.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerPipelineRoutes } from './routes/pipeline.js';
import { registerServiceRoutes } from './routes/services.js';
import { registerSloRoutes } from './routes/slos.js';
import { registerTraceRoutes } from './routes/traces.js';

const DOCS_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>TracePulse API</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <redoc spec-url="/openapi.json"></redoc>
    <script src="https://cdn.redoc.ly/redoc/v2.5.0/bundles/redoc.standalone.js"></script>
  </body>
</html>`;

/** ClickHouse error codes that mean "the query ran out of its budget". */
const CLICKHOUSE_LIMIT_CODES = new Set(['159', '160', '396']);

function errorResponse(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof HttpError) {
    return {
      status: error.statusCode,
      body: {
        error: error.message,
        ...(error.details !== undefined && { details: error.details }),
      },
    };
  }
  if (error instanceof QueryRangeError) return { status: 400, body: { error: error.message } };
  const e = error as { code?: string | number; statusCode?: number; message?: string };
  if (e.code !== undefined && CLICKHOUSE_LIMIT_CODES.has(String(e.code))) {
    return {
      status: 504,
      body: { error: 'query exceeded its time or size limit; narrow the range or filters' },
    };
  }
  // Fastify's own client errors (malformed JSON, unsupported media type).
  if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
    return { status: e.statusCode, body: { error: e.message ?? 'bad request' } };
  }
  return { status: 500, body: { error: 'internal error' } };
}

export function buildApp(deps: ApiDeps, access: ApiAccess): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  const routes = new RouteRegistry(app, access);

  app.setErrorHandler((error, request, reply) => {
    const { status, body } = errorResponse(error);
    if (status >= 500) deps.logger.error({ err: error, url: request.url }, 'request failed');
    void reply.code(status).send(body);
  });
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send({ error: 'not found' });
  });

  app.get('/health', async () => ({ status: 'ok', service: 'observability-api' }));
  app.get('/ready', async (_request, reply) => {
    const clickhouse = await deps.analytics.ping().catch(() => false);
    return reply
      .code(clickhouse ? 200 : 503)
      .send({ status: clickhouse ? 'ready' : 'not_ready', clickhouse });
  });

  registerOverviewRoutes(routes, deps);
  registerServiceRoutes(routes, deps);
  registerTraceRoutes(routes, deps);
  registerSloRoutes(routes, deps);
  registerPipelineRoutes(routes, deps);
  registerDemoRoutes(routes, deps);
  registerBenchmarkRoutes(routes, deps);

  const document = routes.document({
    title: 'TracePulse Observability API',
    version: '0.1.0',
    description:
      'Traces, RED metrics, service dependencies, SLOs, incidents and pipeline health. ' +
      'Every query is a fixed template with bound parameters, a bounded time range and a server-side time limit.',
  });
  app.get('/openapi.json', async () => document);
  app.get('/docs', async (_request, reply) => reply.type('text/html').send(DOCS_HTML));
  return app;
}
