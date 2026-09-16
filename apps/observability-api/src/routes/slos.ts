import { z } from 'zod';
import { MAX_RANGE_MS } from '@tracepulse/clickhouse-client';
import { HttpError, rangeQuery, resolveRange } from '../openapi.js';
import type { RouteRegistry } from '../openapi.js';
import type { ApiDeps } from './deps.js';

const sloName = z.object({ name: z.string().min(1).max(100) });
const incidentId = z.object({ id: z.string().min(1).max(300) });

/** Most points a burn-rate chart gets per window. */
const BURN_RATE_POINTS = 300;

export function registerSloRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  routes.add({
    method: 'GET',
    url: '/api/slos',
    tag: 'slos',
    summary: 'Every SLO with its current SLI, error budget, burn rates and alert state',
    handler: async () => {
      const status = await deps.upstream.engineStatus();
      return {
        evaluatedAt: status.evaluatedAt,
        freshness: status.freshness,
        telemetryAlert: status.telemetryAlert,
        slos: status.slos,
      };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/slos/:name',
    tag: 'slos',
    summary: 'One SLO as the engine last evaluated it',
    params: sloName,
    handler: async ({ params }) => {
      const status = await deps.upstream.engineStatus();
      const slo = status.slos.find((s) => s.slo.name === params.name);
      if (!slo) throw new HttpError(404, `unknown SLO ${params.name}`);
      return { ...slo, engineEvaluatedAt: status.evaluatedAt, freshness: status.freshness };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/slos/:name/burn-rate',
    tag: 'slos',
    summary: 'Burn-rate history per window, as recorded at each engine evaluation',
    params: sloName,
    query: rangeQuery,
    handler: async ({ params, query }) => {
      const range = resolveRange(query);
      const step = Math.max(
        1,
        (range.to.getTime() - range.from.getTime()) / 1000 / BURN_RATE_POINTS,
      );
      const points = await deps.analytics.burnRate(params.name, range, step);
      const windows = new Map<number, typeof points>();
      for (const p of points)
        windows.set(p.windowSeconds, [...(windows.get(p.windowSeconds) ?? []), p]);
      return {
        slo: params.name,
        stepSeconds: Math.round(step),
        windows: [...windows.entries()].map(([windowSeconds, series]) => ({
          windowSeconds,
          points: series.map(({ windowSeconds: _w, ...rest }) => rest),
        })),
      };
    },
  });

  routes.add({
    method: 'GET',
    url: '/api/incidents',
    tag: 'incidents',
    summary: 'Incidents created in the range, newest first',
    query: rangeQuery.extend({
      range: rangeQuery.shape.range.default('7d'),
      status: z.enum(['open', 'resolved']).optional(),
      service: z.string().max(100).optional(),
      slo: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: async ({ query }) => ({
      incidents: await deps.analytics.incidents({
        range: resolveRange(query),
        limit: query.limit,
        ...(query.status && { status: query.status }),
        ...(query.service && { service: query.service }),
        ...(query.slo && { slo: query.slo }),
      }),
    }),
  });

  routes.add({
    method: 'GET',
    url: '/api/incidents/:id',
    tag: 'incidents',
    summary: 'Incident with its transition log, notification attempts and failing traces',
    params: incidentId,
    handler: async ({ params }) => {
      const incident = await deps.analytics.incident(params.id);
      if (!incident) throw new HttpError(404, `unknown incident ${params.id}`);
      const to = incident.resolvedAt ? new Date(incident.resolvedAt) : new Date();
      const from = new Date(
        Math.max(Date.parse(incident.conditionStartedAt) - 60_000, to.getTime() - MAX_RANGE_MS),
      );
      const [events, deliveries, traces] = await Promise.all([
        deps.analytics.incidentEvents(params.id),
        deps.analytics.incidentDeliveries(params.id),
        // Pipeline incidents have no service; their evidence is the pipeline page.
        incident.kind === 'telemetry'
          ? Promise.resolve({ traces: [], total: 0 })
          : deps.analytics.searchTraces({
              range: { from, to },
              service: incident.service,
              status: 'error',
              limit: 20,
            }),
      ]);
      return { incident, events, deliveries, relatedTraces: traces.traces };
    },
  });

  routes.add({
    method: 'POST',
    url: '/api/incidents/:id/acknowledge',
    tag: 'incidents',
    summary: 'Acknowledge an incident (stops escalation; it still resolves on its own)',
    params: incidentId,
    body: z.object({ by: z.string().min(1).max(64).default('dashboard') }),
    handler: async ({ params, body }) => deps.upstream.acknowledge(params.id, body.by),
  });
}
