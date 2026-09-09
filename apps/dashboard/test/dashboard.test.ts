import { describe, expect, it } from 'vitest';
import type { TraceModel } from '@tracepulse/trace-reconstruction';
import { ago, burn, compact, ms, pct } from '../src/format.js';
import { timeTicks, waterfallRows, zoomTo } from '../src/waterfall.js';

type Span = TraceModel['spans'][number];

function span(
  id: string,
  parent: string | null,
  depth: number,
  service: string,
  start: number,
  duration: number,
  children: string[] = [],
  error = false,
): Span {
  return {
    spanId: id,
    parentSpanId: parent,
    depth,
    childIds: children,
    service,
    name: `${service} op`,
    kind: 'SERVER',
    startOffsetMs: start,
    durationMs: duration,
    exclusiveMs: duration,
    skewAdjustmentMs: 0,
    status: error ? 'ERROR' : 'OK',
    statusMessage: '',
    httpStatusCode: null,
    httpMethod: '',
    httpRoute: '',
    errorType: '',
    peerService: '',
    orphan: false,
    onCriticalPath: false,
    criticalPathMs: 0,
    overlapsSibling: false,
    attributes: {},
    events: [],
  };
}

// gateway(0..100) -> order(10..90) -> [inventory(20..40), payment(50..80, error)]
const trace = {
  traceId: 't',
  durationMs: 100,
  spans: [
    span('g', null, 0, 'api-gateway', 0, 100, ['o']),
    span('o', 'g', 1, 'order-service', 10, 80, ['i', 'p']),
    span('i', 'o', 2, 'inventory-service', 20, 20),
    span('p', 'o', 2, 'payment-service', 50, 30, [], true),
  ],
} as unknown as TraceModel;

describe('waterfall', () => {
  it('positions spans as fractions of the trace', () => {
    const rows = waterfallRows(trace, { collapsed: new Set() });
    expect(rows.map((r) => [r.span.spanId, r.left, r.width])).toEqual([
      ['g', 0, 1],
      ['o', 0.1, 0.8],
      ['i', 0.2, 0.2],
      ['p', 0.5, 0.3],
    ]);
  });

  it('hides the subtree of a collapsed span and counts it', () => {
    const rows = waterfallRows(trace, { collapsed: new Set(['o']) });
    expect(rows.map((r) => r.span.spanId)).toEqual(['g', 'o']);
    expect(rows[1]).toMatchObject({ collapsed: true, hiddenCount: 2 });
  });

  it('filters by service or errors but keeps ancestors for context', () => {
    const byService = waterfallRows(trace, {
      collapsed: new Set(),
      services: new Set(['inventory-service']),
    });
    expect(byService.map((r) => r.span.spanId)).toEqual(['g', 'o', 'i']);
    const errors = waterfallRows(trace, { collapsed: new Set(), errorsOnly: true });
    expect(errors.map((r) => r.span.spanId)).toEqual(['g', 'o', 'p']);
  });

  it('rescales to a zoom window', () => {
    const window = zoomTo(trace.spans[3]!, 100);
    const rows = waterfallRows(trace, { collapsed: new Set(), window });
    const payment = rows.find((r) => r.span.spanId === 'p')!;
    expect(payment.left).toBeGreaterThan(0);
    expect(payment.left + payment.width).toBeLessThan(1);
    expect(payment.width).toBeGreaterThan(0.7);
  });

  it('picks round tick steps', () => {
    expect(timeTicks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(timeTicks(0, 487, 6)).toEqual([0, 100, 200, 300, 400]);
  });
});

describe('format', () => {
  it('never shows missing data as zero', () => {
    expect(pct(null)).toBe('—');
    expect(ms(undefined)).toBe('—');
    expect(burn(null)).toBe('—');
    expect(pct(0)).toBe('0.0%');
  });

  it('keeps precision where it matters', () => {
    expect(pct(0.99912)).toBe('99.912%');
    expect(pct(0.5)).toBe('50.0%');
    expect(ms(0.4)).toBe('400 µs');
    expect(ms(1530)).toBe('1.53 s');
    expect(compact(1_234_567)).toBe('1.23M');
    expect(burn(14.4)).toBe('14.4×');
    expect(ago(Date.now() - 90_000)).toBe('1m 30s ago');
  });
});
