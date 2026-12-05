import { describe, expect, it } from 'vitest';
import { nanosToDateTime64 } from '@tracepulse/span-schema';
import { reconstructTrace } from '../src/reconstruct.js';
import type { SpanInput } from '../src/model.js';

const T0 = 1_796_409_000_000_000_000n;
const ms = (v: number) => T0 + BigInt(Math.round(v * 1e6));

function span(
  id: string,
  parent: string,
  service: string,
  startMs: number,
  endMs: number,
  extra: Partial<SpanInput> = {},
): SpanInput {
  return {
    trace_id: 'trace-1',
    span_id: id,
    parent_span_id: parent,
    service_name: service,
    span_name: `${service}:${id}`,
    span_kind: 'INTERNAL',
    start_time: nanosToDateTime64(ms(startMs)),
    end_time: nanosToDateTime64(ms(endMs)),
    status_code: 'UNSET',
    status_message: '',
    http_status_code: 0,
    error_type: '',
    peer_service: '',
    ingested_at: '2020-01-01 00:00:00.000',
    ...extra,
  };
}

/** gateway SERVER -> CLIENT -> order SERVER -> (inventory, payment) in parallel. */
function checkout(): SpanInput[] {
  return [
    span('root', '', 'api-gateway', 0, 100, {
      span_kind: 'SERVER',
      span_name: 'POST /api/checkout',
    }),
    span('gw-client', 'root', 'api-gateway', 2, 98, {
      span_kind: 'CLIENT',
      peer_service: 'order-service',
    }),
    span('order', 'gw-client', 'order-service', 3, 97, { span_kind: 'SERVER' }),
    span('inv-client', 'order', 'order-service', 5, 45, {
      span_kind: 'CLIENT',
      peer_service: 'inventory-service',
    }),
    span('inv', 'inv-client', 'inventory-service', 6, 44, { span_kind: 'SERVER' }),
    span('pay-client', 'order', 'order-service', 10, 90, {
      span_kind: 'CLIENT',
      peer_service: 'payment-service',
    }),
    span('pay', 'pay-client', 'payment-service', 12, 88, { span_kind: 'SERVER' }),
  ];
}

const settled = { now: Date.parse('2030-01-01T00:00:00Z') };

describe('reconstructTrace', () => {
  it('builds the tree in waterfall order with depths and relative times', () => {
    const trace = reconstructTrace(checkout(), settled);
    expect(trace.spans.map((s) => [s.spanId, s.depth])).toEqual([
      ['root', 0],
      ['gw-client', 1],
      ['order', 2],
      ['inv-client', 3],
      ['inv', 4],
      ['pay-client', 3],
      ['pay', 4],
    ]);
    expect(trace.durationMs).toBe(100);
    expect(trace.rootOperation).toBe('POST /api/checkout');
    expect(trace.serviceCount).toBe(4);
    expect(trace.complete).toBe(true);
    expect(trace.warnings).toEqual([]);
  });

  it('is independent of arrival order and ignores duplicate deliveries', () => {
    const spans = checkout();
    const shuffled = [
      spans[6]!,
      spans[3]!,
      spans[0]!,
      spans[6]!,
      spans[5]!,
      spans[1]!,
      spans[4]!,
      spans[2]!,
    ];
    const trace = reconstructTrace(shuffled, settled);
    expect(trace.spanCount).toBe(7);
    expect(trace.duplicateSpanCount).toBe(1);
    expect(trace.spans.map((s) => s.spanId)).toEqual(
      reconstructTrace(checkout(), settled).spans.map((s) => s.spanId),
    );
  });

  it('computes exclusive time over the union of concurrent children', () => {
    const order = reconstructTrace(checkout(), settled).spans.find((s) => s.spanId === 'order')!;
    // order runs 3..97; its children cover 5..90 together (5..45 and 10..90 overlap).
    expect(order.exclusiveMs).toBeCloseTo(94 - 85, 6);
    const pay = reconstructTrace(checkout(), settled).spans.find((s) => s.spanId === 'pay-client')!;
    expect(pay.overlapsSibling).toBe(true);
  });

  it('follows the slowest branch for the critical path', () => {
    const trace = reconstructTrace(checkout(), settled);
    expect(trace.criticalPath).toEqual([
      'root',
      'gw-client',
      'order',
      'pay-client',
      'pay',
      'inv-client',
      'inv',
    ]);
    const critical = new Map(trace.spans.map((s) => [s.spanId, s.criticalPathMs]));
    // Critical time adds up to the trace duration.
    expect([...critical.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6);
    expect(critical.get('pay')).toBeCloseTo(76, 6);
    // inventory only matters before payment starts (5..10 of its 6..44).
    expect(critical.get('inv')).toBeCloseTo(4, 6);
    expect(trace.slowOperations[0]?.spanId).toBe('pay');
    expect(trace.serviceContributions[0]?.service).toBe('payment-service');
  });

  it('derives dependencies from client spans and their server children', () => {
    const trace = reconstructTrace(checkout(), settled);
    const pay = trace.dependencies.find((d) => d.to === 'payment-service')!;
    expect(pay).toMatchObject({ from: 'order-service', calls: 1, errors: 0, totalMs: 80 });
    expect(pay.overheadMs).toBeCloseTo(4, 6);
  });

  it('reports orphans and a missing root as incomplete', () => {
    const spans = checkout().filter((s) => s.span_id !== 'root' && s.span_id !== 'pay-client');
    const trace = reconstructTrace(spans, settled);
    expect(trace.complete).toBe(false);
    const codes = trace.warnings.map((w) => w.code);
    expect(codes).toContain('missing_root');
    expect(codes.filter((c) => c === 'missing_parent')).toHaveLength(2);
    expect(trace.rootOperation).toBeNull();
    expect(trace.spans.find((s) => s.spanId === 'pay')!.orphan).toBe(true);
    expect(trace.spanCount).toBe(5);
  });

  it('flags multiple roots and keeps the longest as primary', () => {
    const trace = reconstructTrace(
      [span('a', '', 'svc', 0, 10), span('b', '', 'svc', 1, 50)],
      settled,
    );
    expect(trace.warnings.map((w) => w.code)).toEqual(['multiple_roots']);
    expect(trace.spans[0]!.spanId).toBe('b');
    expect(trace.complete).toBe(true);
  });

  it('breaks self references and parent cycles instead of looping', () => {
    const trace = reconstructTrace(
      [
        span('r', '', 's', 0, 10),
        span('x', 'y', 's', 1, 2),
        span('y', 'x', 's', 2, 3),
        span('z', 'z', 's', 3, 4),
      ],
      settled,
    );
    expect(trace.spanCount).toBe(4);
    expect(trace.warnings.filter((w) => w.code === 'invalid_parent').length).toBeGreaterThanOrEqual(
      2,
    );
    expect(trace.complete).toBe(false);
  });

  it('corrects clock skew between hosts by shifting the remote subtree', () => {
    // The payment host clock runs 30 ms fast: its server span starts after the client ended.
    const spans = checkout().map((s) =>
      s.span_id === 'pay'
        ? span('pay', 'pay-client', 'payment-service', 60, 136, { span_kind: 'SERVER' })
        : s,
    );
    const trace = reconstructTrace(spans, settled);
    const pay = trace.spans.find((s) => s.spanId === 'pay')!;
    const client = trace.spans.find((s) => s.spanId === 'pay-client')!;
    expect(pay.startOffsetMs).toBeGreaterThanOrEqual(client.startOffsetMs);
    expect(pay.startOffsetMs + pay.durationMs).toBeLessThanOrEqual(
      client.startOffsetMs + client.durationMs + 1e-9,
    );
    expect(pay.durationMs).toBe(76);
    expect(pay.skewAdjustmentMs).toBeCloseTo(-48, 6);
    expect(trace.warnings.map((w) => w.code)).toContain('clock_skew_adjusted');
  });

  it('never shifts spans of the same service relative to each other', () => {
    const spans = [span('r', '', 'svc', 0, 10), span('c', 'r', 'svc', 8, 20)];
    const trace = reconstructTrace(spans, settled);
    expect(trace.spans[1]!.startOffsetMs).toBe(8);
    expect(trace.warnings).toEqual([]);
  });

  it('traces error propagation from the originating span to the root', () => {
    const spans = checkout().map((s) =>
      ['root', 'gw-client', 'order', 'pay-client', 'pay'].includes(s.span_id)
        ? { ...s, status_code: 'ERROR', http_status_code: 503 }
        : s,
    );
    const trace = reconstructTrace(spans, settled);
    expect(trace.status).toBe('ERROR');
    expect(trace.errorPaths).toEqual([['pay', 'pay-client', 'order', 'gw-client', 'root']]);
    expect(trace.dependencies.find((d) => d.to === 'payment-service')!.errors).toBe(1);
  });

  it('marks calls to instrumented services without a server span as missing downstream', () => {
    const spans = checkout().filter((s) => s.span_id !== 'pay');
    const trace = reconstructTrace(spans, {
      ...settled,
      knownServices: new Set(['payment-service']),
    });
    expect(trace.warnings.map((w) => w.code)).toEqual(['missing_downstream']);
    expect(trace.complete).toBe(false);
    // An uninstrumented peer is fine.
    expect(reconstructTrace(spans, settled).complete).toBe(true);
  });

  it('treats freshly ingested traces as possibly incomplete', () => {
    const now = Date.parse('2026-12-04T10:00:05Z');
    const spans = checkout().map((s) => ({ ...s, ingested_at: '2026-12-04 10:00:03.000' }));
    const trace = reconstructTrace(spans, { now });
    expect(trace.warnings.map((w) => w.code)).toEqual(['recently_ingested']);
    expect(trace.complete).toBe(false);
  });

  it('places span events relative to the trace start', () => {
    const spans = checkout().map((s) =>
      s.span_id === 'pay'
        ? {
            ...s,
            event_names: ['exception'],
            event_times: [nanosToDateTime64(ms(50))],
            event_attributes: [{ 'exception.type': 'Timeout' }],
          }
        : s,
    );
    const pay = reconstructTrace(spans, settled).spans.find((s) => s.spanId === 'pay')!;
    expect(pay.events).toEqual([
      { name: 'exception', offsetMs: 50, attributes: { 'exception.type': 'Timeout' } },
    ]);
  });
});
