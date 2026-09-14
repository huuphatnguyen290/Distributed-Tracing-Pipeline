import { describe, expect, it } from 'vitest';
import { decodeTracesData } from '@tracepulse/span-schema';
import { checkoutBody, schedule, traceId } from '../../scripts/workload.js';
import { syntheticTrace } from '../../scripts/synthetic.js';
import { reconcile } from '../../scripts/reconcile.js';

describe('benchmark workload', () => {
  it('schedules constant, ramp and burst rates with reproducible checkout payloads', () => {
    expect(schedule('constant', 10, 40, 0)).toBe(10);
    expect(schedule('ramp', 10, 40, 0.5)).toBe(25);
    expect(schedule('burst', 10, 40, 0.79)).toBe(10);
    expect(schedule('burst', 10, 40, 0.8)).toBe(40);
    expect(checkoutBody(42, 10)).toEqual(checkoutBody(42, 10));
    expect(checkoutBody(42, 10)).not.toEqual(checkoutBody(43, 10));
  });

  it('encodes valid OTLP spans with unique IDs and exact nanosecond timestamps', () => {
    const id = traceId('0123456789abcdef', 42);
    expect(id).toBe('0123456789abcdef000000000000002a');
    const { payload, ids } = syntheticTrace(id, 3, 1_800_000_000_000_000_123n);
    const spans = decodeTracesData(payload).resourceSpans?.[0]?.scopeSpans?.[0]?.spans;
    expect(spans?.map((span) => Buffer.from(span.spanId).toString('hex'))).toEqual(ids);
    expect(spans?.[0]?.startTimeUnixNano.toString()).toBe('1800000000000000123');
    expect(Buffer.from(spans![1]!.parentSpanId!).toString('hex')).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });
});

describe('span loss reconciliation', () => {
  it('detects missing and unexpected IDs independently of duplicate rows', () => {
    const result = reconcile(
      ['a', 'a', 'b'],
      [
        { id: 'b', copies: 3 },
        { id: 'c', copies: 1 },
      ],
    );
    expect(result).toEqual({
      expectedUnique: 2,
      persistedUnique: 2,
      missing: ['a'],
      unexpected: ['c'],
      duplicateRows: 2,
    });
  });
});
