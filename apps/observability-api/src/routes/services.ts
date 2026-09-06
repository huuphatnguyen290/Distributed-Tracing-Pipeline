import { z } from 'zod';
import { HttpError, rangeQuery, resolveRange } from '../openapi.js';
import type { RouteRegistry } from '../openapi.js';
import type { ApiDeps } from './deps.js';

const serviceName = z.object({ name: z.string().min(1).max(100) });
const redQuery = rangeQuery.extend({
  service: z.string().max(100).optional(),
  route: z.string().max(300).optional(),
  byRoute: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
const seriesQuery = rangeQuery.extend({
  service: z.string().max(100).optional(),
  route: z.string().max(300).optional(),
  step: z.coerce.number().int().min(1).max(86_400).optional().describe('Bucket width in seconds'),
});

export function registerServiceRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  routes.add({
    method: 'GET',
    url: '/api/services',
    tag: 'services',
    summary: 'Services seen in the range, with request rate, errors, p99 and telemetry staleness',
    query: rangeQuery,
    handler: async ({ query }) => ({
      services: await deps.analytics.services(resolveRange(query)),
    }),
  });

  routes.add({
    method: 'GET',
    url: '/api/services/:name',
    tag: 'services',
    summary: 'One service: RED totals, endpoints, time series and its direct dependencies',
    params: serviceName,
    query: rangeQuery,
    handler: async ({ params, query }) => {
      const range = resolveRange(query);
      const [totals, endpoints, series, graph] = await Promise.all([
        deps.analytics.redMetrics({ range, service: params.name }),
        deps.analytics.redMetrics({ range, service: params.name, byRoute: true }),
        deps.analytics.redSeries({ range, service: params.name }),
        deps.analytics.dependencies(range),
      ]);
      const edges = graph.edges.filter((e) => e.source === params.name || e.target === params.name);
      if (!totals[0] && edges.length === 0) {
        throw new HttpError(404, `no telemetry for ${params.name} in this range`);
      }
      return {
        service: params.name,
        totals: totals[0] ?? null,
        endpoints,
        series,
        upstream: edges.filter((e) => e.target === params.name),
        downstream: edges.filter((e) => e.source === params.name),
      };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/operations',
    tag: 'services',
    summary: 'RED metrics per service endpoint (route and method)',
    query: rangeQuery.extend({ service: z.string().max(100).optional() }),
    handler: async ({ query }) => ({
      operations: await deps.analytics.redMetrics({
        range: resolveRange(query),
        byRoute: true,
        ...(query.service && { service: query.service }),
      }),
    }),
  });

  routes.add({
    method: 'GET',
    url: '/api/metrics/red',
    tag: 'metrics',
    summary: 'Rate, errors and duration per service (or per endpoint with byRoute=true)',
    query: redQuery,
    handler: async ({ query }) => {
      const range = resolveRange(query);
      const filter = {
        range,
        byRoute: query.byRoute,
        ...(query.service && { service: query.service }),
        ...(query.route && { route: query.route }),
      };
      const [rows, totals] = await Promise.all([
        deps.analytics.redMetrics(filter),
        deps.analytics.redTotals(filter),
      ]);
      return { from: range.from, to: range.to, totals, rows };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/metrics/red/series',
    tag: 'metrics',
    summary: 'Request rate, error rate and latency percentiles over time',
    query: seriesQuery,
    handler: async ({ query }) =>
      deps.analytics.redSeries({
        range: resolveRange(query),
        ...(query.service && { service: query.service }),
        ...(query.route && { route: query.route }),
        ...(query.step && { stepSeconds: query.step }),
      }),
  });

  routes.add({
    method: 'GET',
    url: '/api/dependencies',
    tag: 'services',
    summary: 'Service dependency graph derived from client/server spans',
    query: rangeQuery,
    handler: async ({ query }) => deps.analytics.dependencies(resolveRange(query)),
  });
}
