import { describe, expect, it } from 'vitest';
import { normalizeTracesData } from '../src/normalize.js';
import { OtlpDecodeError, decodeTracesData, encodeTracesData, nanos } from '../src/otlp.js';
import {
  dateTime64ToNanos,
  millisToDateTime64,
  nanosToDateTime64,
  nanosToMillis,
} from '../src/time.js';

const hex = (s: string) => Buffer.from(s, 'hex');
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const ROOT = '00f067aa0ba902b7';
const CHILD = 'a12f345678901234';

// 2026-12-04T18:30:00.123456789Z in nanoseconds: beyond 2^53, must not lose digits.
const START = '1796409000123456789';
const END = '1796409000218456789';

function payload(spans: Array<Record<string, unknown>>, service = 'payment-service') {
  return encodeTracesData({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: service } },
            { key: 'service.version', value: { stringValue: '1.2.3' } },
            { key: 'deployment.environment.name', value: { stringValue: 'local' } },
          ],
        },
        scopeSpans: [{ scope: { name: 'tracepulse.business', version: '0.1.0' }, spans }],
      },
    ],
  });
}

const baseSpan = {
  traceId: hex(TRACE),
  spanId: hex(CHILD),
  parentSpanId: hex(ROOT),
  name: 'POST /payments/authorizations',
  kind: 2,
  startTimeUnixNano: nanos(START),
  endTimeUnixNano: nanos(END),
  attributes: [
    { key: 'http.request.method', value: { stringValue: 'POST' } },
    { key: 'http.route', value: { stringValue: '/payments/authorizations' } },
    { key: 'http.response.status_code', value: { intValue: 503 } },
    { key: 'error.type', value: { stringValue: '503' } },
    { key: 'retry.count', value: { intValue: 2 } },
    { key: 'payment.token', value: { stringValue: 'tok_visa' } },
    { key: 'note', value: { stringValue: 'customer jane@example.com' } },
  ],
  status: { code: 2, message: 'failed for jane@example.com' },
  events: [
    {
      name: 'exception',
      timeUnixNano: nanos('1796409000200000001'),
      attributes: [{ key: 'exception.message', value: { stringValue: 'token tok_abc rejected' } }],
    },
  ],
};

describe('time conversion', () => {
  it('formats nanoseconds without precision loss', () => {
    expect(nanosToDateTime64(BigInt(START))).toBe('2026-12-04 18:30:00.123456789');
    expect(dateTime64ToNanos('2026-12-04 18:30:00.123456789')).toBe(BigInt(START));
  });

  it('keeps sub-microsecond digits that a double would lose', () => {
    // As a double, START + 1 rounds to the same value; as bigint it must not.
    expect(Number(BigInt(START) + 1n)).toBe(Number(START));
    expect(nanosToDateTime64(BigInt(START) + 1n)).toBe('2026-12-04 18:30:00.123456790');
  });

  it('formats milliseconds and converts nanos to fractional millis', () => {
    expect(millisToDateTime64(Date.UTC(2026, 11, 4, 18, 30, 0, 5))).toBe('2026-12-04 18:30:00.005');
    expect(nanosToMillis(95_000_123n)).toBeCloseTo(95.000123, 6);
  });
});

describe('OTLP decoding and normalization', () => {
  it('maps an OTLP span onto the analytical model', () => {
    const { spans, rejected } = normalizeTracesData(
      decodeTracesData(payload([baseSpan])),
      Date.UTC(2026, 11, 4),
    );
    expect(rejected).toEqual([]);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span).toMatchObject({
      trace_id: TRACE,
      span_id: CHILD,
      parent_span_id: ROOT,
      service_name: 'payment-service',
      service_version: '1.2.3',
      deployment_environment: 'local',
      scope_name: 'tracepulse.business',
      span_kind: 'SERVER',
      start_time: '2026-12-04 18:30:00.123456789',
      end_time: '2026-12-04 18:30:00.218456789',
      duration_ns: '95000000',
      status_code: 'ERROR',
      status_message: 'failed for [EMAIL]',
      http_method: 'POST',
      http_route: '/payments/authorizations',
      http_status_code: 503,
      error_type: '503',
      ingested_at: '2026-12-04 00:00:00.000',
    });
    expect(span.attributes['retry.count']).toBe('2');
    expect(span.event_names).toEqual(['exception']);
    expect(span.event_times).toEqual(['2026-12-04 18:30:00.200000001']);
  });

  it('redacts sensitive attributes before persistence', () => {
    const [span] = normalizeTracesData(decodeTracesData(payload([baseSpan]))).spans;
    expect(span?.attributes['payment.token']).toBe('[REDACTED]');
    expect(span?.attributes.note).toBe('customer [EMAIL]');
    expect(span?.event_attributes[0]?.['exception.message']).toBe('token tok_[REDACTED] rejected');
  });

  it('treats a missing or zero parent as a root span', () => {
    const [span] = normalizeTracesData(
      decodeTracesData(payload([{ ...baseSpan, parentSpanId: Buffer.alloc(8) }])),
    ).spans;
    expect(span?.parent_span_id).toBe('');
  });

  it('decodes multiple spans from one record', () => {
    const second = {
      ...baseSpan,
      spanId: hex('1111111111111111'),
      name: 'payment.authorize',
      kind: 1,
    };
    const { spans } = normalizeTracesData(decodeTracesData(payload([baseSpan, second])));
    expect(spans.map((s) => s.span_kind)).toEqual(['SERVER', 'INTERNAL']);
  });

  it.each([
    ['invalid_trace_id', { traceId: Buffer.alloc(16) }],
    ['invalid_span_id', { spanId: hex('0102') }],
    ['invalid_parent_span_id', { parentSpanId: hex('010203') }],
    ['missing_name', { name: '' }],
    ['invalid_timestamps', { endTimeUnixNano: nanos('1796409000000000000') }],
  ])('rejects spans with %s', (reason, override) => {
    const { spans, rejected } = normalizeTracesData(
      decodeTracesData(payload([{ ...baseSpan, ...override }])),
    );
    expect(spans).toEqual([]);
    expect(rejected[0]?.reason).toBe(reason);
  });

  it('raises a typed error for malformed protobuf', () => {
    expect(() => decodeTracesData(Buffer.from([0x0a, 0xff, 0xff, 0xff, 0x0f, 0x01]))).toThrow(
      OtlpDecodeError,
    );
  });

  it('falls back to unknown_service when service.name is missing', () => {
    const data = encodeTracesData({ resourceSpans: [{ scopeSpans: [{ spans: [baseSpan] }] }] });
    expect(normalizeTracesData(decodeTracesData(data)).spans[0]?.service_name).toBe(
      'unknown_service',
    );
  });
});
