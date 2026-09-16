import type { ClickHouseClient } from '@clickhouse/client';
import { TIMEOUT_CONDITION, isoTime, rangeParams, select } from './query.js';
import type { TimeRange } from './query.js';

/**
 * RED metrics from request facts (inbound SERVER spans, one per request a
 * service handled). Rows are deduplicated by span_key before aggregation, so a
 * span delivered twice is one request, and INTERNAL/CLIENT spans are never
 * counted as requests.
 */
export interface RedFilter {
  range: TimeRange;
  service?: string;
  route?: string;
  /** Only requests that entered the system (the gateway's external boundary). */
  rootOnly?: boolean;
}

export interface RedMetrics {
  service: string;
  route: string | null;
  method: string | null;
  requests: number;
  requestsPerSecond: number;
  requestsPerMinute: number;
  errors: number;
  errorRate: number | null;
  http5xx: number;
  http5xxRate: number | null;
  http4xx: number;
  timeouts: number;
  applicationFailures: number;
  avgMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  lastSeen: string | null;
}

interface RedRow {
  service_name: string;
  http_route?: string;
  http_method?: string;
  requests: string;
  errors: string;
  http_5xx: string;
  http_4xx: string;
  timeouts: string;
  app_failures: string;
  avg_ns: number;
  q: string[];
  max_ns: string;
  last_seen: string;
}

function dedupedRequests(filter: RedFilter, params: Record<string, unknown>): string {
  Object.assign(params, rangeParams(filter.range));
  const where = ['end_time >= {from:DateTime64(3)}', 'end_time < {to:DateTime64(3)}'];
  if (filter.service) {
    where.push('service_name = {service:String}');
    params.service = filter.service;
  }
  if (filter.route) {
    where.push('http_route = {route:String}');
    params.route = filter.route;
  }
  if (filter.rootOnly) where.push('is_root = 1');
  return `(
    SELECT service_name, http_route, http_method, end_time, duration_ns,
           http_status_code, status_code, error_type, is_bad, span_key
    FROM request_spans
    WHERE ${where.join(' AND ')}
    LIMIT 1 BY span_key
  )`;
}

const AGGREGATES = `
  count() AS requests,
  countIf(is_bad = 1) AS errors,
  countIf(http_status_code >= 500) AS http_5xx,
  countIf(http_status_code >= 400 AND http_status_code < 500) AS http_4xx,
  countIf(${TIMEOUT_CONDITION}) AS timeouts,
  countIf(status_code = 'ERROR' AND http_status_code < 500) AS app_failures,
  avg(duration_ns) AS avg_ns,
  quantilesExact(0.5, 0.9, 0.95, 0.99)(duration_ns) AS q,
  max(duration_ns) AS max_ns,
  toDateTime64(max(end_time), 3) AS last_seen`;

function toMetrics(row: RedRow, seconds: number): RedMetrics {
  const requests = Number(row.requests);
  const ms = (ns: string | number | undefined) =>
    requests === 0 || ns === undefined ? null : Number(ns) / 1e6;
  const rate = (n: number) => (requests === 0 ? null : n / requests);
  const errors = Number(row.errors);
  const http5xx = Number(row.http_5xx);
  return {
    service: row.service_name,
    route: row.http_route ?? null,
    method: row.http_method ?? null,
    requests,
    requestsPerSecond: requests / seconds,
    requestsPerMinute: (requests / seconds) * 60,
    errors,
    errorRate: rate(errors),
    http5xx,
    http5xxRate: rate(http5xx),
    http4xx: Number(row.http_4xx),
    timeouts: Number(row.timeouts),
    applicationFailures: Number(row.app_failures),
    avgMs: requests === 0 ? null : row.avg_ns / 1e6,
    p50Ms: ms(row.q[0]),
    p90Ms: ms(row.q[1]),
    p95Ms: ms(row.q[2]),
    p99Ms: ms(row.q[3]),
    maxMs: ms(row.max_ns),
    lastSeen: requests === 0 ? null : isoTime(row.last_seen),
  };
}

const seconds = (range: TimeRange) => (range.to.getTime() - range.from.getTime()) / 1000;

/** RED metrics per service, or per service endpoint with `byRoute`. */
export async function redMetrics(
  client: ClickHouseClient,
  filter: RedFilter & { byRoute?: boolean },
): Promise<RedMetrics[]> {
  const params: Record<string, unknown> = {};
  const keys = filter.byRoute ? 'service_name, http_route, http_method' : 'service_name';
  const rows = await select<RedRow>(
    client,
    `SELECT ${keys}, ${AGGREGATES}
     FROM ${dedupedRequests(filter, params)}
     GROUP BY ${keys}
     ORDER BY requests DESC
     LIMIT 1000`,
    params,
  );
  return rows.map((r) => toMetrics(r, seconds(filter.range)));
}

/** Totals across every matching request (one row, zeros when there was no traffic). */
export async function redTotals(client: ClickHouseClient, filter: RedFilter): Promise<RedMetrics> {
  const params: Record<string, unknown> = {};
  const rows = await select<RedRow>(
    client,
    `SELECT 'all' AS service_name, ${AGGREGATES} FROM ${dedupedRequests(filter, params)}`,
    params,
  );
  return toMetrics(rows[0]!, seconds(filter.range));
}

export interface RedPoint {
  time: string;
  requests: number;
  requestsPerSecond: number;
  errors: number;
  errorRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

export const MAX_SERIES_POINTS = 500;

/** Pick a bucket width that keeps a series under MAX_SERIES_POINTS. */
export function seriesStep(range: TimeRange, requestedSeconds?: number): number {
  const minimum = Math.ceil(seconds(range) / MAX_SERIES_POINTS);
  return Math.max(1, requestedSeconds ?? 0, minimum);
}

/** Time series of request rate, errors and latency percentiles; empty buckets are filled with zeros. */
export async function redSeries(
  client: ClickHouseClient,
  filter: RedFilter & { stepSeconds?: number },
): Promise<{ stepSeconds: number; points: RedPoint[] }> {
  const step = seriesStep(filter.range, filter.stepSeconds);
  const params: Record<string, unknown> = { step };
  const rows = await select<{
    bucket: string;
    requests: string;
    errors: string;
    q: string[];
  }>(
    client,
    `SELECT
       toUnixTimestamp(toStartOfInterval(end_time, INTERVAL {step:UInt32} SECOND)) AS bucket,
       count() AS requests,
       countIf(is_bad = 1) AS errors,
       quantilesExact(0.5, 0.95, 0.99)(duration_ns) AS q
     FROM ${dedupedRequests(filter, params)}
     GROUP BY bucket
     ORDER BY bucket`,
    params,
  );
  const byBucket = new Map(rows.map((r) => [Number(r.bucket), r]));
  const points: RedPoint[] = [];
  const first = Math.floor(filter.range.from.getTime() / 1000 / step) * step;
  for (let t = first; t * 1000 < filter.range.to.getTime(); t += step) {
    const row = byBucket.get(t);
    const requests = Number(row?.requests ?? 0);
    const errors = Number(row?.errors ?? 0);
    points.push({
      time: new Date(t * 1000).toISOString(),
      requests,
      requestsPerSecond: requests / step,
      errors,
      // No traffic is "no data", not 0% errors.
      errorRate: requests === 0 ? null : errors / requests,
      p50Ms: row ? Number(row.q[0]) / 1e6 : null,
      p95Ms: row ? Number(row.q[1]) / 1e6 : null,
      p99Ms: row ? Number(row.q[2]) / 1e6 : null,
    });
  }
  return { stepSeconds: step, points };
}

export interface ServiceSummary {
  service: string;
  requests: number;
  errorRate: number | null;
  p99Ms: number | null;
  lastSeen: string | null;
  /** Seconds since the newest span of this service was ingested. */
  stalenessSeconds: number | null;
}

/**
 * Services observed in the range. Includes services that only emitted
 * non-SERVER spans, so a service whose inbound traffic stopped still shows up.
 */
export async function listServices(
  client: ClickHouseClient,
  range: TimeRange,
): Promise<ServiceSummary[]> {
  const [red, seen] = await Promise.all([
    redMetrics(client, { range }),
    select<{ service_name: string; last_ingested: string; staleness: string }>(
      client,
      `SELECT service_name, max(ingested_at) AS last_ingested,
              dateDiff('second', max(ingested_at), now64(3)) AS staleness
       FROM trace_spans
       WHERE start_time >= {from:DateTime64(3)} AND start_time < {to:DateTime64(3)}
       GROUP BY service_name`,
      rangeParams(range),
    ),
  ]);
  const byService = new Map(red.map((r) => [r.service, r]));
  const names = new Set([...byService.keys(), ...seen.map((s) => s.service_name)]);
  const staleness = new Map(seen.map((s) => [s.service_name, Number(s.staleness)]));
  return [...names].sort().map((service) => {
    const r = byService.get(service);
    return {
      service,
      requests: r?.requests ?? 0,
      errorRate: r?.errorRate ?? null,
      p99Ms: r?.p99Ms ?? null,
      lastSeen: r?.lastSeen ?? null,
      stalenessSeconds: staleness.get(service) ?? null,
    };
  });
}
