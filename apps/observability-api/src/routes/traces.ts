import { z } from 'zod';
import { MAX_TRACE_OFFSET, MAX_TRACE_PAGE, TRACE_SORTS } from '@tracepulse/clickhouse-client';
import { reconstructTrace } from '@tracepulse/trace-reconstruction';
import { HttpError, rangeQuery, resolveRange } from '../openapi.js';
import type { RouteRegistry } from '../openapi.js';
import type { ApiDeps } from './deps.js';

const traceId = z.object({
  traceId: z
    .string()
    .regex(/^[0-9a-fA-F]{32}$/, 'expected a 32-character hex trace ID')
    .transform((s) => s.toLowerCase()),
});

const search = rangeQuery.extend({
  traceId: z
    .string()
    .regex(/^[0-9a-fA-F]{32}$/)
    .optional(),
  service: z.string().max(100).optional(),
  operation: z.string().max(300).optional(),
  minDurationMs: z.coerce.number().min(0).optional(),
  maxDurationMs: z.coerce.number().min(0).optional(),
  status: z.enum(['ok', 'error']).optional(),
  httpStatus: z.coerce.number().int().min(100).max(599).optional(),
  sort: z.enum(TRACE_SORTS).default('start_time'),
  order: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(MAX_TRACE_PAGE).default(50),
  offset: z.coerce.number().int().min(0).max(MAX_TRACE_OFFSET).default(0),
});

export function registerTraceRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  routes.add({
    method: 'GET',
    url: '/api/traces',
    tag: 'traces',
    summary: 'Search traces by time, service, operation, duration and status',
    query: search,
    handler: async ({ query }) => {
      const { from: _from, to: _to, range: _range, traceId: id, ...filters } = query;
      const result = await deps.analytics.searchTraces({
        ...filters,
        ...(id && { traceId: id.toLowerCase() }),
        range: resolveRange(query),
      });
      return { ...result, limit: query.limit, offset: query.offset };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/traces/:traceId',
    tag: 'traces',
    summary:
      'Reconstructed trace: span tree, critical path, dependencies and completeness warnings',
    params: traceId,
    handler: async ({ params }) => {
      const spans = await deps.analytics.traceSpans(params.traceId);
      if (spans.length === 0)
        throw new HttpError(404, 'trace not found (it may not be ingested yet)');
      return reconstructTrace(spans, { knownServices: new Set(deps.upstream.services()) });
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/traces/:traceId/spans',
    tag: 'traces',
    summary: 'Stored spans of a trace, one row per span ID',
    params: traceId,
    handler: async ({ params }) => {
      const spans = await deps.analytics.traceSpans(params.traceId);
      if (spans.length === 0)
        throw new HttpError(404, 'trace not found (it may not be ingested yet)');
      return { traceId: params.traceId, spans };
    },
  });
}
