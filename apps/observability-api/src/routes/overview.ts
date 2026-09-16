import type { RouteRegistry } from '../openapi.js';
import { rangeQuery, resolveRange } from '../openapi.js';
import type { ApiDeps } from './deps.js';

/**
 * Landing-page summary. Each part degrades on its own: if the SLO engine is
 * down the traffic numbers still render, with the failure named.
 */
export function registerOverviewRoutes(routes: RouteRegistry, deps: ApiDeps): void {
  routes.add({
    method: 'GET',
    url: '/api/overview',
    tag: 'overview',
    summary:
      'System-wide request rate, errors, latency, SLO and incident summary, and pipeline health',
    query: rangeQuery,
    handler: async ({ query }) => {
      const range = resolveRange(query);
      // A caller's traceparent can make an inbound gateway span a non-root span.
      const ingress = { range, service: 'api-gateway' };
      const settle = <T>(p: Promise<T>) =>
        p.then(
          (value) => ({ value, error: null as string | null }),
          (error: unknown) => ({ value: null, error: (error as Error).message }),
        );
      const [totals, series, services, incidents, engine] = await Promise.all([
        settle(deps.analytics.redTotals(ingress)),
        settle(deps.analytics.redSeries(ingress)),
        settle(deps.analytics.services(range)),
        settle(
          deps.analytics.incidents({
            range: { from: new Date(range.to.getTime() - 7 * 86_400_000), to: range.to },
            status: 'open',
          }),
        ),
        settle(deps.upstream.engineStatus()),
      ]);
      const sampler = deps.sampler;
      return {
        from: range.from,
        to: range.to,
        traffic: totals.value,
        series: series.value,
        services: services.value,
        openIncidents: incidents.value,
        slos:
          engine.value?.slos.map((s) => ({
            name: s.slo.name,
            service: s.slo.service,
            objective: s.slo.objective,
            budget: s.budget,
            alert: s.alert,
          })) ?? null,
        telemetry: engine.value?.freshness ?? null,
        pipeline: {
          spansAcceptedPerSecond: sampler.rate('collector.accepted'),
          spansPersistedPerSecond: sampler.rate('consumer.persisted'),
          consumerLag: sampler.latest()?.values['consumer.lag'] ?? null,
          ingestLatencyP99Seconds: sampler.latencyQuantile(0.99),
        },
        errors: Object.fromEntries(
          Object.entries({ totals, series, services, incidents, engine })
            .filter(([, r]) => r.error)
            .map(([k, r]) => [k, r.error]),
        ),
      };
    },
  });
}
