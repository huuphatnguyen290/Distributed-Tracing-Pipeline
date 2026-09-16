import type { ClickHouseClient } from '@clickhouse/client';
import { isoTime, rangeParams, select } from './query.js';
import type { TimeRange } from './query.js';

export const TRACE_SORTS = ['start_time', 'duration', 'span_count'] as const;
export type TraceSort = (typeof TRACE_SORTS)[number];

export interface TraceSearch {
  range: TimeRange;
  traceId?: string;
  /** Trace touches this service. */
  service?: string;
  /** Root operation (e.g. `POST /api/checkout`). */
  operation?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  status?: 'ok' | 'error';
  httpStatus?: number;
  sort?: TraceSort;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface TraceSummary {
  traceId: string;
  startTime: string;
  durationMs: number;
  spanCount: number;
  errorSpanCount: number;
  serviceCount: number;
  services: string[];
  rootService: string | null;
  rootOperation: string | null;
  rootStatus: string | null;
  rootHttpStatus: number | null;
  hasRoot: boolean;
  lastIngestedAt: string;
}

interface SummaryRow {
  trace_id: string;
  t_start: string;
  duration_ms: number;
  span_count: string;
  error_span_count: string;
  t_services: string[];
  t_root_service: string;
  t_root_name: string;
  t_root_status: string;
  t_root_http_status: number;
  t_has_root: number;
  t_last_ingested_at: string;
}

export const MAX_TRACE_PAGE = 200;
export const MAX_TRACE_OFFSET = 10_000;

/**
 * Search trace summaries. Span counts are uniqExact merges over span IDs, so
 * duplicate deliveries never inflate them. Duration is the root span's when
 * the root has arrived, otherwise the observed extent of the spans so far.
 */
export async function searchTraces(
  client: ClickHouseClient,
  search: TraceSearch,
): Promise<{ traces: TraceSummary[]; total: number }> {
  const params: Record<string, unknown> = { ...rangeParams(search.range) };
  const having: string[] = ['t_start >= {from:DateTime64(3)}', 't_start < {to:DateTime64(3)}'];
  const where: string[] = [
    // Coarse pre-filter on the stored partial minimum; HAVING applies the exact bound.
    'start_time >= {from:DateTime64(3)} - INTERVAL 1 HOUR',
    'start_time < {to:DateTime64(3)}',
  ];
  if (search.traceId) {
    where.push('trace_id = {traceId:String}');
    params.traceId = search.traceId.toLowerCase();
  }
  if (search.service) {
    having.push('has(t_services, {service:String})');
    params.service = search.service;
  }
  if (search.operation) {
    having.push('t_root_name = {operation:String}');
    params.operation = search.operation;
  }
  if (search.minDurationMs !== undefined) {
    having.push('duration_ms >= {minDuration:Float64}');
    params.minDuration = search.minDurationMs;
  }
  if (search.maxDurationMs !== undefined) {
    having.push('duration_ms <= {maxDuration:Float64}');
    params.maxDuration = search.maxDurationMs;
  }
  if (search.status === 'error') having.push('error_span_count > 0');
  if (search.status === 'ok') having.push('error_span_count = 0');
  if (search.httpStatus !== undefined) {
    having.push('t_root_http_status = {httpStatus:UInt16}');
    params.httpStatus = search.httpStatus;
  }

  const sortColumn = { start_time: 't_start', duration: 'duration_ms', span_count: 'span_count' }[
    search.sort ?? 'start_time'
  ];
  const direction = search.order === 'asc' ? 'ASC' : 'DESC';
  params.limit = Math.min(Math.max(search.limit ?? 50, 1), MAX_TRACE_PAGE);
  params.offset = Math.min(Math.max(search.offset ?? 0, 0), MAX_TRACE_OFFSET);

  const base = `
    SELECT
      trace_id,
      min(start_time) AS t_start,
      max(end_time) AS t_end,
      groupUniqArrayArray(services) AS t_services,
      uniqExactMerge(span_ids) AS span_count,
      uniqExactIfMerge(error_span_ids) AS error_span_count,
      max(root_service) AS t_root_service,
      max(root_name) AS t_root_name,
      max(root_status) AS t_root_status,
      max(root_http_status) AS t_root_http_status,
      max(root_duration_ns) AS t_root_duration_ns,
      max(has_root) AS t_has_root,
      max(last_ingested_at) AS t_last_ingested_at,
      if(t_has_root = 1, t_root_duration_ns / 1e6, dateDiff('microsecond', t_start, t_end) / 1e3) AS duration_ms
    FROM trace_summaries
    WHERE ${where.join(' AND ')}
    GROUP BY trace_id
    HAVING ${having.join(' AND ')}`;

  const [rows, totals] = await Promise.all([
    select<SummaryRow>(
      client,
      `${base}
       ORDER BY ${sortColumn} ${direction}, trace_id
       LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
      params,
    ),
    select<{ total: string }>(client, `SELECT count() AS total FROM (${base})`, params),
  ]);

  return {
    total: Number(totals[0]?.total ?? 0),
    traces: rows.map((r) => ({
      traceId: r.trace_id,
      startTime: isoTime(r.t_start),
      durationMs: Number(r.duration_ms),
      spanCount: Number(r.span_count),
      errorSpanCount: Number(r.error_span_count),
      serviceCount: r.t_services.length,
      services: [...r.t_services].sort(),
      rootService: r.t_root_service || null,
      rootOperation: r.t_root_name || null,
      rootStatus: r.t_root_status || null,
      rootHttpStatus: r.t_root_http_status || null,
      hasRoot: r.t_has_root === 1,
      lastIngestedAt: isoTime(r.t_last_ingested_at),
    })),
  };
}

export interface StoredSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  service_name: string;
  span_name: string;
  span_kind: string;
  start_time: string;
  end_time: string;
  duration_ns: string;
  status_code: string;
  status_message: string;
  http_method: string;
  http_route: string;
  http_status_code: number;
  error_type: string;
  peer_service: string;
  attributes: Record<string, string>;
  event_times: string[];
  event_names: string[];
  event_attributes: Array<Record<string, string>>;
  ingested_at: string;
}

export const MAX_TRACE_SPANS = 10_000;

/**
 * Every stored span of a trace, one row per span ID (duplicate deliveries
 * collapsed by LIMIT 1 BY). The summary's time bounds prune partitions so the
 * lookup does not scan the whole retention period.
 */
export async function getTraceSpans(
  client: ClickHouseClient,
  traceId: string,
): Promise<StoredSpan[]> {
  const id = traceId.toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(id)) return [];
  const bounds = await select<{ lo: string; hi: string; n: string }>(
    client,
    `SELECT min(start_time) AS lo, max(end_time) AS hi, count() AS n
     FROM trace_summaries WHERE trace_id = {id:String}`,
    { id },
  );
  if (!bounds[0] || Number(bounds[0].n) === 0) return [];
  return select<StoredSpan>(
    client,
    `SELECT
       trace_id, span_id, parent_span_id, service_name, span_name, span_kind,
       start_time, end_time, duration_ns, status_code, status_message,
       http_method, http_route, http_status_code, error_type, peer_service,
       attributes, event_times, event_names, event_attributes, ingested_at
     FROM trace_spans
     WHERE trace_id = {id:String}
       AND start_time >= toDateTime64({start:String}, 9) - INTERVAL 1 HOUR
       AND start_time <= toDateTime64({end:String}, 9) + INTERVAL 1 HOUR
     ORDER BY start_time, span_id, ingested_at DESC
     LIMIT 1 BY span_id
     LIMIT {max:UInt32}`,
    { id, start: bounds[0].lo, end: bounds[0].hi, max: MAX_TRACE_SPANS },
  );
}

export interface StoredSpanCounts {
  /** Distinct (trace_id, span_id) pairs: what was actually kept. */
  unique: number;
  /** Stored rows before ReplacingMergeTree merges collapse redeliveries. */
  rows: number;
}

/** Distinct and raw span rows whose spans started in the range. */
export async function storedSpanCounts(
  client: ClickHouseClient,
  range: TimeRange,
): Promise<StoredSpanCounts> {
  const rows = await select<{ unique_spans: string; stored_rows: string }>(
    client,
    `SELECT uniqExact(trace_id, span_id) AS unique_spans, count() AS stored_rows
     FROM trace_spans
     WHERE start_time >= {from:DateTime64(3)} AND start_time < {to:DateTime64(3)}`,
    rangeParams(range),
  );
  return { unique: Number(rows[0]?.unique_spans ?? 0), rows: Number(rows[0]?.stored_rows ?? 0) };
}
