/**
 * The analytical span model, one row per span in ClickHouse `trace_spans`.
 * Field names match column names. Logical identity is (trace_id, span_id).
 */
export type SpanKindName =
  'UNSPECIFIED' | 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
export type StatusCodeName = 'UNSET' | 'OK' | 'ERROR';

export interface SpanRecord {
  trace_id: string;
  span_id: string;
  /** Empty string for root spans. */
  parent_span_id: string;
  trace_state: string;

  service_name: string;
  service_version: string;
  deployment_environment: string;
  service_instance_id: string;
  scope_name: string;
  scope_version: string;

  span_name: string;
  span_kind: SpanKindName;

  /** DateTime64(9) text, UTC. */
  start_time: string;
  end_time: string;
  /** UInt64 nanoseconds as a decimal string (exceeds 2^53). */
  duration_ns: string;

  status_code: StatusCodeName;
  status_message: string;

  /** Promoted attributes used by RED/SLO queries. Empty / 0 when absent. */
  http_method: string;
  http_route: string;
  http_status_code: number;
  error_type: string;
  /** Downstream service for CLIENT spans (peer.service or server.address). */
  peer_service: string;

  attributes: Record<string, string>;
  resource_attributes: Record<string, string>;

  event_times: string[];
  event_names: string[];
  event_attributes: Array<Record<string, string>>;

  link_trace_ids: string[];
  link_span_ids: string[];
  link_attributes: Array<Record<string, string>>;

  /** DateTime64(3) text: when the consumer processed the span. */
  ingested_at: string;
}

export const SPAN_KIND_NAMES: readonly SpanKindName[] = [
  'UNSPECIFIED',
  'INTERNAL',
  'SERVER',
  'CLIENT',
  'PRODUCER',
  'CONSUMER',
];

export const STATUS_CODE_NAMES: readonly StatusCodeName[] = ['UNSET', 'OK', 'ERROR'];

export type RejectionReason =
  | 'invalid_trace_id'
  | 'invalid_span_id'
  | 'invalid_parent_span_id'
  | 'missing_name'
  | 'invalid_timestamps';

export interface RejectedSpan {
  reason: RejectionReason;
  trace_id: string;
  span_id: string;
  service_name: string;
  span_name: string;
}

export interface NormalizedBatch {
  spans: SpanRecord[];
  rejected: RejectedSpan[];
}
