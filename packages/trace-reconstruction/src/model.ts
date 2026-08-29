/**
 * Input and output shapes of trace reconstruction.
 *
 * Input rows come straight from ClickHouse `trace_spans` and may contain
 * duplicate deliveries, arrive in any order and miss spans that are still in
 * flight (or were lost). The output is the visualization model the API serves.
 */
export interface SpanInput {
  trace_id: string;
  span_id: string;
  parent_span_id: string;
  service_name: string;
  span_name: string;
  span_kind: string;
  /** DateTime64(9) text, UTC. */
  start_time: string;
  end_time: string;
  status_code: string;
  status_message: string;
  http_method?: string;
  http_route?: string;
  http_status_code: number;
  error_type: string;
  peer_service: string;
  attributes?: Record<string, string>;
  event_times?: string[];
  event_names?: string[];
  event_attributes?: Array<Record<string, string>>;
  /** DateTime64(3) text. Used to tell whether more spans may still arrive. */
  ingested_at?: string;
}

export type WarningCode =
  | 'missing_root'
  | 'multiple_roots'
  | 'missing_parent'
  | 'invalid_parent'
  | 'duplicate_spans'
  | 'clock_skew_adjusted'
  | 'missing_downstream'
  | 'recently_ingested';

export interface TraceWarning {
  code: WarningCode;
  message: string;
  spanId?: string;
}

export interface SpanEvent {
  name: string;
  offsetMs: number;
  attributes: Record<string, string>;
}

export interface ReconstructedSpan {
  spanId: string;
  parentSpanId: string | null;
  depth: number;
  childIds: string[];
  service: string;
  name: string;
  kind: string;
  /** Offset from the trace start after clock-skew correction. */
  startOffsetMs: number;
  durationMs: number;
  /** Time not covered by any child (overlapping children counted once). */
  exclusiveMs: number;
  /** Shift applied to correct clock skew between hosts (0 when none). */
  skewAdjustmentMs: number;
  status: 'OK' | 'ERROR';
  statusMessage: string;
  httpStatusCode: number | null;
  httpMethod: string;
  httpRoute: string;
  errorType: string;
  peerService: string;
  /** No parent in the trace although the span names one. */
  orphan: boolean;
  onCriticalPath: boolean;
  /** Time this span itself contributes to the critical path. */
  criticalPathMs: number;
  /** Starts while a sibling is still running. */
  overlapsSibling: boolean;
  attributes: Record<string, string>;
  events: SpanEvent[];
}

export interface ServiceContribution {
  service: string;
  spanCount: number;
  errorCount: number;
  exclusiveMs: number;
  criticalPathMs: number;
}

export interface DependencyCall {
  from: string;
  to: string;
  calls: number;
  errors: number;
  /** Sum of client-observed durations. */
  totalMs: number;
  /** Client duration not covered by the server span (network, queueing, retries). */
  overheadMs: number;
}

export interface TraceModel {
  traceId: string;
  startTime: string;
  durationMs: number;
  spanCount: number;
  duplicateSpanCount: number;
  serviceCount: number;
  services: string[];
  status: 'OK' | 'ERROR';
  rootOperation: string | null;
  rootService: string | null;
  /** False when spans are known or suspected to be missing. */
  complete: boolean;
  warnings: TraceWarning[];
  /** Depth-first order, children sorted by start time: ready for a waterfall. */
  spans: ReconstructedSpan[];
  criticalPath: string[];
  serviceContributions: ServiceContribution[];
  dependencies: DependencyCall[];
  /** Each path runs from the span where an error originated up towards the root. */
  errorPaths: string[][];
  /** Spans with the largest exclusive time on the critical path. */
  slowOperations: Array<{ spanId: string; service: string; name: string; exclusiveMs: number }>;
}
