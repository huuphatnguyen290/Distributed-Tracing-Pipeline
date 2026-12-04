import { Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Process-wide Prometheus registry. Every package registers its metrics here
 * so a service exposes a single /metrics document. Labels must stay low
 * cardinality: never put trace IDs, span IDs, order IDs or user IDs in them.
 */
export const metricsRegistry = new Registry();

let defaultsRegistered = false;

export function registerDefaultMetrics(labels: Record<string, string> = {}): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;
  metricsRegistry.setDefaultLabels(labels);
  collectDefaultMetrics({ register: metricsRegistry });
}
