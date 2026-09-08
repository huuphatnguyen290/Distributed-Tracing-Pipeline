import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  dependencyGraph,
  getTraceSpans,
  insertSpans,
  listServices,
  redMetrics,
  redSeries,
  redTotals,
  searchTraces,
} from '@tracepulse/clickhouse-client';
import { millisToDateTime64 } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import { reconstructTrace } from '@tracepulse/trace-reconstruction';
import { startClickHouse } from '../support/clickhouse.js';
import type { ClickHouseHarness } from '../support/clickhouse.js';
import { makeSpan, newSpanId, newTraceId } from '../support/spans.js';

let ch: ClickHouseHarness;
const now = Date.now();
const range = { from: new Date(now - 10 * 60_000), to: new Date(now + 60_000) };

/**
 * A checkout trace through all four services. `paymentStatus` sets the
 * payment response; a 5xx propagates to the order service and the gateway.
 */
function checkout(startMs: number, paymentStatus = 201, paymentMs = 60): SpanRecord[] {
  const traceId = newTraceId();
  const ids = { root: newSpanId(), gwClient: newSpanId(), order: newSpanId() };
  const inv = { client: newSpanId(), server: newSpanId() };
  const pay = { client: newSpanId(), server: newSpanId() };
  const failed = paymentStatus >= 500;
  const upstream = failed ? 502 : 201;
  const err = (status: number) => (status >= 500 ? { status_code: 'ERROR' as const } : {});
  const total = 20 + paymentMs;
  return [
    makeSpan({
      trace_id: traceId,
      span_id: ids.root,
      startMs,
      durationMs: total + 4,
      http_status_code: upstream,
      ...err(upstream),
    }),
    makeSpan({
      trace_id: traceId,
      span_id: ids.gwClient,
      parent_span_id: ids.root,
      span_kind: 'CLIENT',
      span_name: 'POST',
      http_route: '',
      peer_service: 'order-service',
      startMs: startMs + 1,
      durationMs: total + 2,
      http_status_code: upstream,
      ...err(upstream),
    }),
    makeSpan({
      trace_id: traceId,
      span_id: ids.order,
      parent_span_id: ids.gwClient,
      service_name: 'order-service',
      span_name: 'POST /orders',
      http_route: '/orders',
      startMs: startMs + 2,
      durationMs: total,
      http_status_code: upstream,
      ...err(upstream),
    }),
    makeSpan({
      trace_id: traceId,
      span_id: inv.client,
      parent_span_id: ids.order,
      service_name: 'order-service',
      span_kind: 'CLIENT',
      span_name: 'POST',
      http_route: '',
      peer_service: 'inventory-service',
      startMs: startMs + 3,
      durationMs: 15,
      http_status_code: 201,
    }),
    makeSpan({
      trace_id: traceId,
      span_id: inv.server,
      parent_span_id: inv.client,
      service_name: 'inventory-service',
      span_name: 'POST /inventory/reservations',
      http_route: '/inventory/reservations',
      startMs: startMs + 4,
      durationMs: 13,
      http_status_code: 201,
    }),
    makeSpan({
      trace_id: traceId,
      span_id: pay.client,
      parent_span_id: ids.order,
      service_name: 'order-service',
      span_kind: 'CLIENT',
      span_name: 'POST',
      http_route: '',
      peer_service: 'payment-service',
      startMs: startMs + 19,
      durationMs: paymentMs + 1,
      http_status_code: paymentStatus,
      ...err(paymentStatus),
    }),
    makeSpan({
      trace_id: traceId,
      span_id: pay.server,
      parent_span_id: pay.client,
      service_name: 'payment-service',
      span_name: 'POST /payments/authorizations',
      http_route: '/payments/authorizations',
      startMs: startMs + 19.5,
      durationMs: paymentMs,
      http_status_code: paymentStatus,
      ...err(paymentStatus),
    }),
  ];
}

let failedTraceId = '';
let slowTraceId = '';

beforeAll(async () => {
  ch = await startClickHouse('tracepulse_analytics');
  const spans: SpanRecord[] = [];
  for (let i = 0; i < 18; i++) spans.push(...checkout(now - 5 * 60_000 + i * 1000));
  const failed = checkout(now - 2 * 60_000, 503);
  failedTraceId = failed[0]!.trace_id;
  const slow = checkout(now - 60_000, 201, 900);
  slowTraceId = slow[0]!.trace_id;
  spans.push(...failed, ...slow);
  await insertSpans(ch.client, spans);
  // Redeliver everything (consumer crash before commit): metrics must not move.
  const later = millisToDateTime64(Date.now());
  await insertSpans(
    ch.client,
    spans.map((s) => ({ ...s, ingested_at: later })),
  );
});

afterAll(async () => {
  await ch?.stop();
});

describe('analytics queries over duplicated telemetry', () => {
  it('counts each request once per service', async () => {
    const red = await redMetrics(ch.client, { range });
    const byService = Object.fromEntries(red.map((r) => [r.service, r]));
    expect(byService['api-gateway']!.requests).toBe(20);
    expect(byService['payment-service']!.requests).toBe(20);
    expect(byService['payment-service']!.errors).toBe(1);
    expect(byService['payment-service']!.errorRate).toBeCloseTo(0.05, 10);
    expect(byService['api-gateway']!.http5xx).toBe(1);
    expect(byService['payment-service']!.maxMs).toBeCloseTo(900, 3);
  });

  it('reports the gateway boundary separately from all services', async () => {
    const root = await redTotals(ch.client, { range, rootOnly: true });
    expect(root.requests).toBe(20);
    const all = await redTotals(ch.client, { range });
    expect(all.requests).toBe(80);
  });

  it('treats a window without traffic as no data rather than zero errors', async () => {
    const empty = await redTotals(ch.client, {
      range: { from: new Date(now - 3 * 3600_000), to: new Date(now - 2 * 3600_000) },
    });
    expect(empty.requests).toBe(0);
    expect(empty.errorRate).toBeNull();
    expect(empty.p99Ms).toBeNull();
  });

  it('breaks metrics down by endpoint', async () => {
    const routes = await redMetrics(ch.client, {
      range,
      service: 'inventory-service',
      byRoute: true,
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      route: '/inventory/reservations',
      method: 'POST',
      requests: 20,
    });
  });

  it('fills a time series with explicit empty buckets', async () => {
    const series = await redSeries(ch.client, { range, service: 'api-gateway', stepSeconds: 60 });
    expect(series.stepSeconds).toBe(60);
    expect(series.points.reduce((sum, p) => sum + p.requests, 0)).toBe(20);
    expect(series.points.some((p) => p.requests === 0 && p.errorRate === null)).toBe(true);
  });

  it('builds the dependency graph from client-server span pairs', async () => {
    const graph = await dependencyGraph(ch.client, range);
    const edge = (s: string, t: string) =>
      graph.edges.find((e) => e.source === s && e.target === t);
    expect(graph.edges).toHaveLength(3);
    expect(edge('api-gateway', 'order-service')!.calls).toBe(20);
    expect(edge('order-service', 'payment-service')).toMatchObject({
      calls: 20,
      errors: 1,
      instrumented: true,
    });
    expect(edge('order-service', 'inventory-service')!.errorRate).toBe(0);
    expect(graph.nodes.map((n) => n.service)).toEqual([
      'api-gateway',
      'inventory-service',
      'order-service',
      'payment-service',
    ]);
  });

  it('lists services with freshness', async () => {
    const services = await listServices(ch.client, range);
    expect(services.map((s) => s.service)).toHaveLength(4);
    expect(services.every((s) => s.stalenessSeconds !== null && s.stalenessSeconds < 120)).toBe(
      true,
    );
  });

  it('searches traces by status, duration and service with exact span counts', async () => {
    const errors = await searchTraces(ch.client, { range, status: 'error' });
    expect(errors.total).toBe(1);
    // ISO 8601 with milliseconds, so browsers do not read it as local time.
    expect(errors.traces[0]?.startTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(errors.traces[0]).toMatchObject({
      traceId: failedTraceId,
      spanCount: 7,
      serviceCount: 4,
      rootHttpStatus: 502,
    });

    const slow = await searchTraces(ch.client, { range, minDurationMs: 500 });
    expect(slow.traces.map((t) => t.traceId)).toEqual([slowTraceId]);

    const page = await searchTraces(ch.client, {
      range,
      service: 'payment-service',
      limit: 5,
      sort: 'duration',
    });
    expect(page.total).toBe(20);
    expect(page.traces).toHaveLength(5);
    expect(page.traces[0]!.traceId).toBe(slowTraceId);
  });

  it('loads one row per span and reconstructs the trace', async () => {
    const spans = await getTraceSpans(ch.client, failedTraceId);
    expect(spans).toHaveLength(7);
    const trace = reconstructTrace(spans, { now: Date.now() + 60_000 });
    expect(trace.complete).toBe(true);
    expect(trace.status).toBe('ERROR');
    expect(trace.errorPaths[0]![0]).toBe(
      spans.find((s) => s.service_name === 'payment-service')!.span_id,
    );
    expect(await getTraceSpans(ch.client, 'not-a-trace-id')).toEqual([]);
  });
});
