import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertSpans, runMigrations, createClickHouse } from '@tracepulse/clickhouse-client';
import { millisToDateTime64 } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import { MIGRATIONS_DIR, queryRows, startClickHouse } from '../support/clickhouse.js';
import type { ClickHouseHarness } from '../support/clickhouse.js';
import { makeSpan, newSpanId, newTraceId } from '../support/spans.js';

let ch: ClickHouseHarness;

beforeAll(async () => {
  ch = await startClickHouse();
});

afterAll(async () => {
  await ch?.stop();
});

/** A checkout trace: gateway SERVER (503) -> CLIENT -> order SERVER (503) -> INTERNAL. */
function failedCheckout(startMs: number): SpanRecord[] {
  const traceId = newTraceId();
  const root = newSpanId();
  const client = newSpanId();
  const order = newSpanId();
  return [
    makeSpan({
      trace_id: traceId,
      span_id: root,
      startMs,
      durationMs: 120,
      http_status_code: 503,
      status_code: 'ERROR',
    }),
    makeSpan({
      trace_id: traceId,
      span_id: client,
      parent_span_id: root,
      span_kind: 'CLIENT',
      span_name: 'POST',
      http_route: '',
      startMs: startMs + 2,
      durationMs: 110,
      http_status_code: 503,
      status_code: 'ERROR',
    }),
    makeSpan({
      trace_id: traceId,
      span_id: order,
      parent_span_id: client,
      service_name: 'order-service',
      span_name: 'POST /orders',
      http_route: '/orders',
      startMs: startMs + 5,
      durationMs: 100,
      http_status_code: 503,
      status_code: 'ERROR',
    }),
    makeSpan({
      trace_id: traceId,
      parent_span_id: order,
      service_name: 'order-service',
      span_kind: 'INTERNAL',
      span_name: 'checkout.reserve-inventory',
      http_method: '',
      http_route: '',
      http_status_code: 0,
      startMs: startMs + 6,
      durationMs: 40,
    }),
  ];
}

describe('ClickHouse storage', () => {
  it('re-running migrations is a no-op', async () => {
    const admin = createClickHouse(ch.env, { database: null });
    const result = await runMigrations({
      adminClient: admin,
      client: ch.client,
      database: ch.env.CLICKHOUSE_DATABASE,
      dir: MIGRATIONS_DIR,
      variables: {},
    });
    await admin.close();
    expect(result.applied).toEqual([]);
    expect(result.skipped.length).toBeGreaterThanOrEqual(4);
  });

  it('keeps analytical counts exact when a whole batch is redelivered', async () => {
    const start = Date.now() - 60_000;
    const okTrace = [makeSpan({ startMs: start, durationMs: 80 })];
    const failed = failedCheckout(start + 1000);
    const batch = [...okTrace, ...failed];
    await insertSpans(ch.client, batch);

    // A consumer crash before offset commit: the same spans arrive again in a
    // different batch (new ingested_at, so block-level dedup cannot catch it).
    const later = millisToDateTime64(Date.now());
    await insertSpans(
      ch.client,
      batch.map((s) => ({ ...s, ingested_at: later })),
    );

    const traceIds = [...new Set(batch.map((s) => s.trace_id))];

    const [raw] = await queryRows<{ rows: string; unique: string }>(
      ch.client,
      `SELECT count() AS rows, uniqExact(trace_id, span_id) AS unique
       FROM trace_spans WHERE trace_id IN {ids:Array(String)}`,
      { ids: traceIds },
    );
    expect(Number(raw!.rows)).toBe(batch.length * 2); // duplicates physically present
    expect(Number(raw!.unique)).toBe(batch.length);

    const summaries = await queryRows<{
      trace_id: string;
      spans: string;
      errors: string;
      root: string;
      has_root: number;
    }>(
      ch.client,
      `SELECT trace_id, uniqExactMerge(span_ids) AS spans, uniqExactIfMerge(error_span_ids) AS errors,
              max(root_service) AS root, max(has_root) AS has_root
       FROM trace_summaries WHERE trace_id IN {ids:Array(String)} GROUP BY trace_id`,
      { ids: traceIds },
    );
    const failedSummary = summaries.find((s) => s.trace_id === failed[0]!.trace_id)!;
    expect(Number(failedSummary.spans)).toBe(4);
    expect(Number(failedSummary.errors)).toBe(3);
    expect(failedSummary.root).toBe('api-gateway');

    const requests = await queryRows<{ service_name: string; requests: string; bad: string }>(
      ch.client,
      `SELECT service_name, uniqExact(span_key) AS requests, uniqExactIf(span_key, is_bad = 1) AS bad
       FROM request_spans WHERE trace_id IN {ids:Array(String)} GROUP BY service_name ORDER BY service_name`,
      { ids: traceIds },
    );
    // Only SERVER spans are requests: 2 gateway requests, 1 order request.
    expect(requests.map((r) => [r.service_name, Number(r.requests), Number(r.bad)])).toEqual([
      ['api-gateway', 2, 1],
      ['order-service', 1, 1],
    ]);

    const rollup = await queryRows<{ requests: string; bad: string }>(
      ch.client,
      `SELECT uniqExactMerge(requests) AS requests, uniqExactIfMerge(bad_requests) AS bad
       FROM request_rollup_10s
       WHERE service_name = 'api-gateway' AND bucket >= toDateTime({from:UInt32})`,
      { from: Math.floor(start / 1000) - 20 },
    );
    expect([Number(rollup[0]!.requests), Number(rollup[0]!.bad)]).toEqual([2, 1]);
  });

  it('drops an identical retried insert block at write time', async () => {
    const batch = [makeSpan(), makeSpan()];
    await insertSpans(ch.client, batch);
    await insertSpans(ch.client, batch); // identical block, e.g. retry after a timeout
    const [row] = await queryRows<{ rows: string }>(
      ch.client,
      'SELECT count() AS rows FROM trace_spans WHERE trace_id IN {ids:Array(String)}',
      { ids: batch.map((s) => s.trace_id) },
    );
    expect(Number(row!.rows)).toBe(2);
  });

  it('preserves nanosecond timestamps exactly', async () => {
    const span = makeSpan({
      start_time: '2026-12-04 18:30:00.123456789',
      end_time: '2026-12-04 18:30:00.218456790',
      duration_ns: '95000001',
    });
    await insertSpans(ch.client, [span]);
    const [row] = await queryRows<{ start: string; end: string; diff: string }>(
      ch.client,
      `SELECT toString(start_time) AS start, toString(end_time) AS end,
              toString(toUnixTimestamp64Nano(end_time) - toUnixTimestamp64Nano(start_time)) AS diff
       FROM trace_spans WHERE trace_id = {id:String}`,
      { id: span.trace_id },
    );
    expect(row).toEqual({
      start: '2026-12-04 18:30:00.123456789',
      end: '2026-12-04 18:30:00.218456790',
      diff: '95000001',
    });
  });
});
