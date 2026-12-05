import type { ClickHouseClient } from '@clickhouse/client';

/**
 * Guard rails applied to every analytical query issued on behalf of an API
 * caller. Queries are fixed templates with bound parameters; callers can only
 * choose values, never SQL.
 */
export const ANALYTICS_QUERY_SETTINGS = {
  max_execution_time: 15,
  max_result_rows: '100000',
  result_overflow_mode: 'throw',
  // 2 = read-only queries that may still adjust the limits above.
  readonly: '2',
} as const;

/** Longest time range any analytical query may scan. */
export const MAX_RANGE_MS = 31 * 24 * 3600 * 1000;

export class QueryRangeError extends RangeError {}

export interface TimeRange {
  from: Date;
  to: Date;
}

export function validateRange(range: TimeRange, maxMs = MAX_RANGE_MS): TimeRange {
  const from = range.from.getTime();
  const to = range.to.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to))
    throw new QueryRangeError('invalid time range');
  if (to <= from) throw new QueryRangeError('`to` must be after `from`');
  if (to - from > maxMs)
    throw new QueryRangeError(`time range exceeds ${Math.round(maxMs / 86_400_000)} days`);
  return range;
}

/** ClickHouse DateTime64(3) text for a bound parameter. */
export function chTime(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

export function rangeParams(range: TimeRange): { from: string; to: string } {
  validateRange(range);
  return { from: chTime(range.from), to: chTime(range.to) };
}

export async function select<T>(
  client: ClickHouseClient,
  query: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const result = await client.query({
    query,
    query_params: params,
    format: 'JSONEachRow',
    clickhouse_settings: ANALYTICS_QUERY_SETTINGS,
  });
  return result.json<T>();
}

/** Spans counted as timeouts: client-side deadline errors or gateway timeouts. */
export const TIMEOUT_CONDITION =
  "(error_type IN ('timeout', 'TimeoutError', 'AbortError', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT') OR http_status_code IN (408, 504))";

/** ClickHouse DateTime64 text ('2026-01-01 10:00:00.000') to ISO 8601. */
export const isoTime = (value: string): string =>
  // Keep milliseconds: DateTime64(9) text has nanoseconds, which Date does not hold.
  `${value.replace(' ', 'T').replace(/(\.\d{3})\d+$/, '$1')}Z`;
