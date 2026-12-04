import { redactAttributeValue, sanitizeErrorMessage } from '@tracepulse/shared';
import type { NormalizedBatch, RejectedSpan, SpanRecord } from './model.js';
import { SPAN_KIND_NAMES, STATUS_CODE_NAMES } from './model.js';
import type { LongLike, OtlpAnyValue, OtlpKeyValue, OtlpSpan, OtlpTracesData } from './otlp.js';
import { millisToDateTime64, nanosToDateTime64 } from './time.js';

const MAX_ATTRIBUTES = 128;
const MAX_VALUE_LENGTH = 4096;
const MAX_NAME_LENGTH = 512;
const MAX_EVENTS = 64;

export function toHex(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.length === 0) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

export function toBigInt(value: LongLike | number | undefined): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  return BigInt(value.toString());
}

/**
 * Render any OTLP value as a string for Map(String, String) storage.
 * Decoded protobuf messages inherit proto3 defaults (e.g. stringValue: '')
 * from their prototype, so the set oneof member is found via own properties.
 */
export function anyValueToString(value: OtlpAnyValue | undefined): string {
  if (!value) return '';
  const has = (key: keyof OtlpAnyValue) => Object.hasOwn(value, key) && value[key] != null;
  if (has('stringValue')) return value.stringValue!;
  if (has('boolValue')) return String(value.boolValue);
  if (has('intValue')) return toBigInt(value.intValue).toString();
  if (has('doubleValue')) return String(value.doubleValue);
  if (has('arrayValue'))
    return JSON.stringify((value.arrayValue!.values ?? []).map(anyValueToString));
  if (has('kvlistValue')) {
    const entries = (value.kvlistValue!.values ?? []).map((kv) => [
      kv.key,
      anyValueToString(kv.value),
    ]);
    return JSON.stringify(Object.fromEntries(entries));
  }
  if (has('bytesValue')) return Buffer.from(value.bytesValue!).toString('base64');
  return '';
}

/** Flatten, bound and redact a key/value list. */
export function attributesToMap(list: OtlpKeyValue[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!list) return out;
  for (const kv of list.slice(0, MAX_ATTRIBUTES)) {
    if (!kv.key) continue;
    let value = anyValueToString(kv.value);
    if (value.length > MAX_VALUE_LENGTH) value = value.slice(0, MAX_VALUE_LENGTH);
    out[kv.key] = String(redactAttributeValue(kv.key, value));
  }
  return out;
}

function isAllZero(bytes: Uint8Array): boolean {
  for (const b of bytes) if (b !== 0) return false;
  return true;
}

function validate(span: OtlpSpan, start: bigint, end: bigint): RejectedSpan['reason'] | undefined {
  if (!span.traceId || span.traceId.length !== 16 || isAllZero(span.traceId))
    return 'invalid_trace_id';
  if (!span.spanId || span.spanId.length !== 8 || isAllZero(span.spanId)) return 'invalid_span_id';
  if (span.parentSpanId && span.parentSpanId.length !== 0 && span.parentSpanId.length !== 8) {
    return 'invalid_parent_span_id';
  }
  if (!span.name) return 'missing_name';
  if (start <= 0n || end < start) return 'invalid_timestamps';
  return undefined;
}

/**
 * Turn one decoded TracesData payload into span rows. Invalid spans are
 * returned separately (never silently dropped) so the consumer can count and
 * dead-letter them.
 */
export function normalizeTracesData(
  data: OtlpTracesData,
  ingestedAtMs = Date.now(),
): NormalizedBatch {
  const spans: SpanRecord[] = [];
  const rejected: RejectedSpan[] = [];
  const ingestedAt = millisToDateTime64(ingestedAtMs);

  for (const rs of data.resourceSpans ?? []) {
    const resource = attributesToMap(rs.resource?.attributes);
    const serviceName = resource['service.name'] || 'unknown_service';
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        const start = toBigInt(span.startTimeUnixNano);
        const end = toBigInt(span.endTimeUnixNano);
        const reason = validate(span, start, end);
        if (reason) {
          rejected.push({
            reason,
            trace_id: toHex(span.traceId),
            span_id: toHex(span.spanId),
            service_name: serviceName,
            span_name: span.name ?? '',
          });
          continue;
        }
        const attributes = attributesToMap(span.attributes);
        const events = (span.events ?? []).slice(0, MAX_EVENTS);
        spans.push({
          trace_id: toHex(span.traceId),
          span_id: toHex(span.spanId),
          parent_span_id:
            span.parentSpanId && !isAllZero(span.parentSpanId) ? toHex(span.parentSpanId) : '',
          trace_state: span.traceState ?? '',
          service_name: serviceName,
          service_version: resource['service.version'] ?? '',
          deployment_environment:
            resource['deployment.environment.name'] ?? resource['deployment.environment'] ?? '',
          service_instance_id: resource['service.instance.id'] ?? '',
          scope_name: ss.scope?.name ?? '',
          scope_version: ss.scope?.version ?? '',
          span_name: span.name.slice(0, MAX_NAME_LENGTH),
          span_kind: SPAN_KIND_NAMES[span.kind] ?? 'UNSPECIFIED',
          start_time: nanosToDateTime64(start),
          end_time: nanosToDateTime64(end),
          duration_ns: (end - start).toString(),
          status_code: STATUS_CODE_NAMES[span.status?.code ?? 0] ?? 'UNSET',
          status_message: sanitizeErrorMessage(span.status?.message ?? ''),
          http_method: attributes['http.request.method'] ?? attributes['http.method'] ?? '',
          http_route: attributes['http.route'] ?? '',
          http_status_code: parseStatus(
            attributes['http.response.status_code'] ?? attributes['http.status_code'],
          ),
          error_type: attributes['error.type'] ?? '',
          peer_service: attributes['peer.service'] ?? attributes['server.address'] ?? '',
          attributes,
          resource_attributes: resource,
          event_times: events.map((e) => nanosToDateTime64(toBigInt(e.timeUnixNano))),
          event_names: events.map((e) => e.name ?? ''),
          event_attributes: events.map((e) => {
            const attrs = attributesToMap(e.attributes);
            if (attrs['exception.message'])
              attrs['exception.message'] = sanitizeErrorMessage(attrs['exception.message']);
            if (attrs['exception.stacktrace']) {
              attrs['exception.stacktrace'] = sanitizeErrorMessage(attrs['exception.stacktrace']);
            }
            return attrs;
          }),
          link_trace_ids: (span.links ?? []).map((l) => toHex(l.traceId)),
          link_span_ids: (span.links ?? []).map((l) => toHex(l.spanId)),
          link_attributes: (span.links ?? []).map((l) => attributesToMap(l.attributes)),
          ingested_at: ingestedAt,
        });
      }
    }
  }
  return { spans, rejected };
}

function parseStatus(value: string | undefined): number {
  if (!value) return 0;
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0;
}
