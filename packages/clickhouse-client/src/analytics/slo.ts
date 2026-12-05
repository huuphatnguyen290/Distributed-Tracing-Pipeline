import type { ClickHouseClient } from '@clickhouse/client';
import { chTime, select } from './query.js';

/**
 * Sliding-window SLI counts, computed in ClickHouse.
 *
 * Two query designs answer the same question:
 * - raw:    request_spans, exact window bounds, uniqExact over span_key. Best
 *           for short windows (30 s - 1 h) where freshness matters most.
 * - rollup: request_rollup_10s, merging 10-second uniqExact states. Scans
 *           ~1/1000 of the rows for long windows; the window start is rounded
 *           down to a 10-second bucket (at most 10 s extra on a >= 2 h window).
 * Both are duplicate-safe: a request delivered twice is one set element.
 */
export interface SloSelector {
  service: string;
  route?: string;
  /** Latency SLOs: a request slower than this is bad. Omit for availability. */
  latencyThresholdMs?: number;
}

export interface WindowCount {
  windowMs: number;
  eligible: number;
  bad: number;
  source: 'raw' | 'rollup';
}

/** Rollup columns exist only for these latency thresholds. */
export const ROLLUP_LATENCY_THRESHOLDS: Record<number, string> = {
  100: 'over_100ms',
  300: 'over_300ms',
  1000: 'over_1000ms',
};

export function rollupSupports(selector: SloSelector): boolean {
  return (
    selector.latencyThresholdMs === undefined ||
    selector.latencyThresholdMs in ROLLUP_LATENCY_THRESHOLDS
  );
}

function filters(selector: SloSelector, params: Record<string, unknown>): string {
  params.service = selector.service;
  if (!selector.route) return 'service_name = {service:String}';
  params.route = selector.route;
  return 'service_name = {service:String} AND http_route = {route:String}';
}

export async function sloWindowCountsRaw(
  client: ClickHouseClient,
  selector: SloSelector,
  windowsMs: number[],
  now: Date,
): Promise<WindowCount[]> {
  if (windowsMs.length === 0) return [];
  const params: Record<string, unknown> = { now: chTime(now), maxWindow: Math.max(...windowsMs) };
  const badCondition =
    selector.latencyThresholdMs === undefined ? 'is_bad = 1' : 'duration_ns > {thresholdNs:UInt64}';
  if (selector.latencyThresholdMs !== undefined)
    params.thresholdNs = selector.latencyThresholdMs * 1_000_000;
  const columns = windowsMs.map((w, i) => {
    params[`w${i}`] = w;
    const inWindow = `end_time > {now:DateTime64(3)} - toIntervalMillisecond({w${i}:UInt64})`;
    return `uniqExactIf(span_key, ${inWindow}) AS e${i}, uniqExactIf(span_key, ${inWindow} AND ${badCondition}) AS b${i}`;
  });
  const rows = await select<Record<string, string>>(
    client,
    `SELECT ${columns.join(',\n')}
     FROM request_spans
     WHERE ${filters(selector, params)}
       AND end_time > {now:DateTime64(3)} - toIntervalMillisecond({maxWindow:UInt64})
       AND end_time <= {now:DateTime64(3)}`,
    params,
  );
  const row = rows[0] ?? {};
  return windowsMs.map((windowMs, i) => ({
    windowMs,
    eligible: Number(row[`e${i}`] ?? 0),
    bad: Number(row[`b${i}`] ?? 0),
    source: 'raw',
  }));
}

export async function sloWindowCountsRollup(
  client: ClickHouseClient,
  selector: SloSelector,
  windowsMs: number[],
  now: Date,
): Promise<WindowCount[]> {
  if (windowsMs.length === 0) return [];
  if (!rollupSupports(selector)) throw new RangeError('latency threshold has no rollup column');
  const params: Record<string, unknown> = { now: chTime(now), maxWindow: Math.max(...windowsMs) };
  const badState =
    selector.latencyThresholdMs === undefined
      ? 'bad_requests'
      : ROLLUP_LATENCY_THRESHOLDS[selector.latencyThresholdMs]!;
  const columns = windowsMs.map((w, i) => {
    params[`w${i}`] = w;
    const inWindow = `bucket >= toStartOfInterval({now:DateTime64(3)} - toIntervalMillisecond({w${i}:UInt64}), INTERVAL 10 SECOND)`;
    return `uniqExactMergeIf(requests, ${inWindow}) AS e${i}, uniqExactIfMergeIf(${badState}, ${inWindow}) AS b${i}`;
  });
  const rows = await select<Record<string, string>>(
    client,
    `SELECT ${columns.join(',\n')}
     FROM request_rollup_10s
     WHERE ${filters(selector, params)}
       AND bucket >= toStartOfInterval({now:DateTime64(3)} - toIntervalMillisecond({maxWindow:UInt64}), INTERVAL 10 SECOND)
       AND bucket <= {now:DateTime64(3)}`,
    params,
  );
  const row = rows[0] ?? {};
  return windowsMs.map((windowMs, i) => ({
    windowMs,
    eligible: Number(row[`e${i}`] ?? 0),
    bad: Number(row[`b${i}`] ?? 0),
    source: 'rollup',
  }));
}

/** Earliest request fact for the selector within the period: how much of the SLO period has data. */
export async function sloDataSince(
  client: ClickHouseClient,
  selector: SloSelector,
  periodMs: number,
  now: Date,
): Promise<Date | null> {
  const params: Record<string, unknown> = { now: chTime(now), period: periodMs };
  const rows = await select<{ first: string; n: string }>(
    client,
    `SELECT min(bucket) AS first, count() AS n
     FROM request_rollup_10s
     WHERE ${filters(selector, params)}
       AND bucket >= {now:DateTime64(3)} - toIntervalMillisecond({period:UInt64})`,
    params,
  );
  if (!rows[0] || Number(rows[0].n) === 0) return null;
  return new Date(`${rows[0].first.replace(' ', 'T')}Z`);
}

export interface TelemetryFreshness {
  /** Newest span ingestion anywhere in the pipeline. */
  newestIngestedAt: string | null;
  /** Seconds since then; null when nothing has ever been ingested. */
  stalenessSeconds: number | null;
  /** Spans ingested in the last minute. */
  recentSpans: number;
}

/**
 * How current the stored telemetry is. Without recent ingestion an SLO window
 * cannot be trusted, whatever its counts say.
 */
export async function telemetryFreshness(
  client: ClickHouseClient,
  now: Date,
): Promise<TelemetryFreshness> {
  const rows = await select<{ newest: string; recent: string; total: string }>(
    client,
    `SELECT max(ingested_at) AS newest,
            countIf(ingested_at > {now:DateTime64(3)} - INTERVAL 1 MINUTE) AS recent,
            count() AS total
     FROM trace_spans
     WHERE start_time > {now:DateTime64(3)} - INTERVAL 1 DAY`,
    { now: chTime(now) },
  );
  const row = rows[0];
  if (!row || Number(row.total) === 0)
    return { newestIngestedAt: null, stalenessSeconds: null, recentSpans: 0 };
  const newest = Date.parse(`${row.newest.replace(' ', 'T')}Z`);
  return {
    newestIngestedAt: new Date(newest).toISOString(),
    stalenessSeconds: Math.max(0, (now.getTime() - newest) / 1000),
    recentSpans: Number(row.recent),
  };
}
