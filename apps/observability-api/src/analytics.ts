import {
  burnRateHistory,
  dependencyGraph,
  getIncident,
  getTraceSpans,
  incidentDeliveries,
  incidentEvents,
  listIncidents,
  listServices,
  redMetrics,
  redSeries,
  redTotals,
  searchTraces,
  storedSpanCounts,
  telemetryFreshness,
} from '@tracepulse/clickhouse-client';
import type { ClickHouseClient } from '@tracepulse/clickhouse-client';

/**
 * The ClickHouse queries the API serves, bound to one client. Routes depend
 * on this shape rather than on the client, so they can be tested with fakes.
 */
export function createAnalytics(client: ClickHouseClient) {
  return {
    searchTraces: (search: Parameters<typeof searchTraces>[1]) => searchTraces(client, search),
    traceSpans: (traceId: string) => getTraceSpans(client, traceId),
    redMetrics: (filter: Parameters<typeof redMetrics>[1]) => redMetrics(client, filter),
    redTotals: (filter: Parameters<typeof redTotals>[1]) => redTotals(client, filter),
    redSeries: (filter: Parameters<typeof redSeries>[1]) => redSeries(client, filter),
    services: (range: Parameters<typeof listServices>[1]) => listServices(client, range),
    dependencies: (range: Parameters<typeof dependencyGraph>[1]) => dependencyGraph(client, range),
    incidents: (filter: Parameters<typeof listIncidents>[1]) => listIncidents(client, filter),
    incident: (id: string) => getIncident(client, id),
    incidentEvents: (id: string) => incidentEvents(client, id),
    incidentDeliveries: (id: string) => incidentDeliveries(client, id),
    burnRate: (slo: string, range: Parameters<typeof burnRateHistory>[2], stepSeconds: number) =>
      burnRateHistory(client, slo, range, stepSeconds),
    freshness: () => telemetryFreshness(client, new Date()),
    storedSpans: (range: Parameters<typeof storedSpanCounts>[1]) => storedSpanCounts(client, range),
    ping: async () => (await client.ping()).success,
  };
}

export type Analytics = ReturnType<typeof createAnalytics>;
