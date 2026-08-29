import type { ClickHouseClient } from '@clickhouse/client';
import { TIMEOUT_CONDITION, rangeParams, select } from './query.js';
import type { TimeRange } from './query.js';

export interface DependencyEdge {
  source: string;
  target: string;
  /** True when the target emitted a matching SERVER span (it is instrumented). */
  instrumented: boolean;
  calls: number;
  callsPerSecond: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  errors: number;
  errorRate: number;
  timeouts: number;
  timeoutRate: number;
}

export interface DependencyGraph {
  nodes: Array<{ service: string; external: boolean }>;
  edges: DependencyEdge[];
}

interface EdgeRow {
  source: string;
  target: string;
  instrumented: number;
  calls: string;
  avg_ns: number;
  q: string[];
  errors: string;
  timeouts: string;
}

/**
 * Service dependencies derived from traces, not configuration.
 *
 * Each call is counted once, from its CLIENT span. The callee is the service
 * of the SERVER span whose parent is that CLIENT span; when no such span
 * exists (uninstrumented peer, or the callee was down) the client's
 * peer.service / server.address names it. The matching SERVER span is not
 * counted again, so a call is never a request on both sides of the edge.
 * Latency and errors are as the caller experienced them.
 */
export async function dependencyGraph(
  client: ClickHouseClient,
  range: TimeRange,
): Promise<DependencyGraph> {
  const params = rangeParams(range);
  const rows = await select<EdgeRow>(
    client,
    `SELECT
       c.service_name AS source,
       if(s.service_name != '', s.service_name, if(c.peer_service != '', c.peer_service, 'unknown')) AS target,
       max(s.service_name != '') AS instrumented,
       count() AS calls,
       avg(c.duration_ns) AS avg_ns,
       quantilesExact(0.95, 0.99)(c.duration_ns) AS q,
       countIf(c.status_code = 'ERROR' OR c.http_status_code >= 500) AS errors,
       countIf(c.is_timeout = 1) AS timeouts
     FROM
     (
       SELECT trace_id, span_id, service_name, peer_service, duration_ns,
              status_code, http_status_code, toUInt8(${TIMEOUT_CONDITION}) AS is_timeout
       FROM trace_spans
       WHERE span_kind = 'CLIENT'
         AND start_time >= {from:DateTime64(3)} AND start_time < {to:DateTime64(3)}
       LIMIT 1 BY trace_id, span_id
     ) AS c
     LEFT JOIN
     (
       SELECT trace_id, parent_span_id, any(service_name) AS service_name
       FROM trace_spans
       WHERE span_kind = 'SERVER' AND parent_span_id != ''
         AND start_time >= {from:DateTime64(3)} - INTERVAL 1 MINUTE
         AND start_time < {to:DateTime64(3)} + INTERVAL 5 MINUTE
       GROUP BY trace_id, parent_span_id
     ) AS s
     ON s.trace_id = c.trace_id AND s.parent_span_id = c.span_id
     GROUP BY source, target
     HAVING source != target
     ORDER BY calls DESC
     LIMIT 500`,
    params,
  );
  const seconds = (range.to.getTime() - range.from.getTime()) / 1000;
  const edges = rows.map((r): DependencyEdge => {
    const calls = Number(r.calls);
    return {
      source: r.source,
      target: r.target,
      instrumented: r.instrumented === 1,
      calls,
      callsPerSecond: calls / seconds,
      avgMs: r.avg_ns / 1e6,
      p95Ms: Number(r.q[0]) / 1e6,
      p99Ms: Number(r.q[1]) / 1e6,
      errors: Number(r.errors),
      errorRate: Number(r.errors) / calls,
      timeouts: Number(r.timeouts),
      timeoutRate: Number(r.timeouts) / calls,
    };
  });

  const instrumented = new Set<string>();
  for (const e of edges) {
    instrumented.add(e.source);
    if (e.instrumented) instrumented.add(e.target);
  }
  const nodes = new Map<string, { service: string; external: boolean }>();
  for (const e of edges) {
    for (const name of [e.source, e.target]) {
      nodes.set(name, { service: name, external: !instrumented.has(name) });
    }
  }
  return { nodes: [...nodes.values()].sort((a, b) => a.service.localeCompare(b.service)), edges };
}
