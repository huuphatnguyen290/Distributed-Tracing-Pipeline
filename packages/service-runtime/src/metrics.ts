import { Counter, Histogram } from 'prom-client';
import { metricsRegistry } from '@tracepulse/shared';

/**
 * Prometheus RED metrics for each service, independent of tracing. The route
 * label is the Fastify route template (e.g. /orders/:orderId), never the raw
 * URL, so cardinality stays bounded.
 */
export const httpMetrics = {
  requests: new Counter({
    name: 'http_server_requests_total',
    help: 'Completed HTTP requests',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [metricsRegistry],
  }),
  duration: new Histogram({
    name: 'http_server_request_duration_seconds',
    help: 'HTTP request duration',
    labelNames: ['method', 'route', 'status_class'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [metricsRegistry],
  }),
  faultsInjected: new Counter({
    name: 'fault_injections_total',
    help: 'Requests affected by an injected fault',
    labelNames: ['kind'] as const,
    registers: [metricsRegistry],
  }),
};
