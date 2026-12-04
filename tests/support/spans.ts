import { randomBytes } from 'node:crypto';
import { millisToDateTime64, nanosToDateTime64 } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';

export const newTraceId = () => randomBytes(16).toString('hex');
export const newSpanId = () => randomBytes(8).toString('hex');

/** Build a fully populated span row for storage tests. Times are in ms since epoch. */
export function makeSpan(
  overrides: Partial<SpanRecord> & { startMs?: number; durationMs?: number } = {},
): SpanRecord {
  const { startMs = Date.now() - 5_000, durationMs = 25, ...rest } = overrides;
  const startNs = BigInt(Math.round(startMs * 1e6));
  const endNs = startNs + BigInt(Math.round(durationMs * 1e6));
  return {
    trace_id: newTraceId(),
    span_id: newSpanId(),
    parent_span_id: '',
    trace_state: '',
    service_name: 'api-gateway',
    service_version: '0.1.0',
    deployment_environment: 'test',
    service_instance_id: 'test-instance',
    scope_name: '@opentelemetry/instrumentation-http',
    scope_version: '0.302.0',
    span_name: 'POST /api/checkout',
    span_kind: 'SERVER',
    start_time: nanosToDateTime64(startNs),
    end_time: nanosToDateTime64(endNs),
    duration_ns: (endNs - startNs).toString(),
    status_code: 'UNSET',
    status_message: '',
    http_method: 'POST',
    http_route: '/api/checkout',
    http_status_code: 201,
    error_type: '',
    peer_service: '',
    attributes: {},
    resource_attributes: { 'service.name': rest.service_name ?? 'api-gateway' },
    event_times: [],
    event_names: [],
    event_attributes: [],
    link_trace_ids: [],
    link_span_ids: [],
    link_attributes: [],
    ingested_at: millisToDateTime64(Date.now()),
    ...rest,
  };
}
