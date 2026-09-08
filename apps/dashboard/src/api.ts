import type { TraceModel } from '@tracepulse/trace-reconstruction';

/**
 * Typed client for the observability API. Every number on the dashboard
 * comes through here from ClickHouse, the SLO engine or the pipeline's own
 * metrics; the dashboard computes nothing it could present as measured.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN_KEY = 'tracepulse.apiToken';

export function apiToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setApiToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const token = apiToken();
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body !== undefined && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });
  if (response.status === 204) return null as T;
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok) throw new ApiError(response.status, body?.error ?? `HTTP ${response.status}`);
  return body as T;
}

/** Build a query string, dropping empty values. */
export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export interface RedMetrics {
  service: string;
  route: string | null;
  method: string | null;
  requests: number;
  requestsPerSecond: number;
  errors: number;
  errorRate: number | null;
  http5xx: number;
  http4xx: number;
  timeouts: number;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  lastSeen: string | null;
}

export interface RedPoint {
  time: string;
  requests: number;
  requestsPerSecond: number;
  errors: number;
  errorRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

export interface RedSeries {
  stepSeconds: number;
  points: RedPoint[];
}

export interface ServiceSummary {
  service: string;
  requests: number;
  errorRate: number | null;
  p99Ms: number | null;
  lastSeen: string | null;
  stalenessSeconds: number | null;
}

export interface DependencyEdge {
  source: string;
  target: string;
  instrumented: boolean;
  calls: number;
  callsPerSecond: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  errors: number;
  errorRate: number;
  timeouts: number;
  timeoutRate: number;
}

export interface DependencyGraph {
  nodes: Array<{ service: string; external: boolean }>;
  edges: DependencyEdge[];
}

export interface TraceSummary {
  traceId: string;
  startTime: string;
  durationMs: number;
  spanCount: number;
  errorSpanCount: number;
  serviceCount: number;
  services: string[];
  rootService: string | null;
  rootOperation: string | null;
  rootStatus: string | null;
  rootHttpStatus: number | null;
  hasRoot: boolean;
}

export type { TraceModel };

export type SliState = 'ok' | 'no_data' | 'insufficient_traffic' | 'stale';

export interface SliWindow {
  label: string;
  windowMs: number;
  source: 'raw' | 'rollup' | string;
  sli: {
    state: SliState;
    eligible: number;
    good: number;
    bad: number;
    availability: number | null;
    observedErrorRate: number | null;
    allowedErrorRate: number;
    burnRate: number | null;
  };
}

export interface RuleEvaluation {
  ruleId: string;
  severity: string;
  satisfied: boolean;
  requiredConsecutive: number;
  dataState: SliState;
  shortWindowMs: number;
  longWindowMs: number | null;
  shortBurnRate: number | null;
  longBurnRate: number | null;
  shortEligible: number;
  burnRateThreshold: number;
}

export interface ErrorBudget {
  allowedBadRequests: number;
  badRequests: number;
  consumed: number | null;
  remaining: number | null;
  periodCoverage: number;
  partialPeriod: boolean;
  projection: { remainingMs: number | null; assumptions: string } | null;
  dataSince: string | null;
}

export interface SloStatus {
  slo: {
    name: string;
    service: string;
    route?: string;
    type: 'availability' | 'latency' | string;
    objective: number;
    period: number;
    thresholdMs?: number;
    description?: string;
  };
  evaluatedAt: string;
  windows: SliWindow[];
  budget: ErrorBudget;
  rules: RuleEvaluation[];
  alert: {
    status: string;
    severity: string | null;
    incidentId: string | null;
    conditionSince: number | null;
    peakBurnRate: number | null;
  };
}

export interface Freshness {
  newestIngestedAt: string | null;
  stalenessSeconds: number | null;
  recentSpans: number;
}

export interface SlosResponse {
  evaluatedAt: string | null;
  freshness: Freshness | null;
  telemetryAlert: { status: string; incidentId: string | null };
  slos: SloStatus[];
}

export interface BurnRateHistory {
  slo: string;
  stepSeconds: number;
  windows: Array<{
    windowSeconds: number;
    points: Array<{
      time: string;
      burnRate: number | null;
      availability: number | null;
      eligible: number;
      state: string;
    }>;
  }>;
}

export interface Incident {
  incidentId: string;
  alertKey: string;
  slo: string;
  service: string;
  kind: string;
  severity: string;
  status: string;
  conditionStartedAt: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  peakBurnRate: number;
  summary: string;
  updatedAt: string;
}

export interface IncidentDetail {
  incident: Incident;
  events: Array<{
    eventId: string;
    type: string;
    severity: string | null;
    notify: boolean;
    at: string;
    publishedAt: string | null;
    payload: { title?: string; text?: string; observed?: Record<string, unknown> } | null;
  }>;
  deliveries: Array<{
    eventId: string;
    channel: string;
    attempt: number;
    outcome: string;
    error: string | null;
    attemptedAt: string;
    latencyMs: number;
  }>;
  relatedTraces: TraceSummary[];
}

export interface PipelineStatus {
  sampledAt: string | null;
  windowSeconds: number;
  components: Record<string, boolean>;
  collector: {
    acceptedPerSecond: number | null;
    refusedPerSecond: number | null;
    exportedPerSecond: number | null;
    exportFailuresPerSecond: number | null;
    queueSize: number | null;
    queueCapacity: number | null;
  };
  consumer: {
    recordsPerSecond: number | null;
    decodedPerSecond: number | null;
    persistedPerSecond: number | null;
    rejectedPerSecond: number | null;
    deadLetteredPerSecond: number | null;
    duplicatesInBatchPerSecond: number | null;
    insertFailuresPerSecond: number | null;
    insertRetriesPerSecond: number | null;
    lag: number | null;
    bufferedSpans: number | null;
    paused: boolean;
    storageDegraded: boolean;
    ingestLatencyP50Seconds: number | null;
    ingestLatencyP99Seconds: number | null;
    instances: Array<{ url: string; status: Record<string, unknown> }>;
  };
  totals: {
    spansAccepted: number | null;
    spansPersisted: number | null;
    spansDeadLettered: number | null;
    spansRejected: number | null;
    spansExported: number | null;
    spansRefused: number | null;
    recordsReceived: number | null;
    spansDecoded: number | null;
    duplicatesInBatch: number | null;
    redeliveredSkipped: number | null;
    insertFailures: number | null;
    insertRetries: number | null;
  };
  stored: {
    windowSeconds: number;
    uniqueSpans: number;
    rows: number;
    duplicateRows: number;
  } | null;
  storage: Freshness | null;
  sloEngine: {
    lastSuccess: number | null;
    telemetryStalenessSeconds: number | null;
    outbox: number | null;
    evaluationErrorsPerSecond: number | null;
  };
  alerts: { deliveredPerSecond: number | null; failedPerSecond: number | null };
}

export interface ThroughputPoint {
  time: string;
  accepted: number | null;
  exported: number | null;
  consumed: number | null;
  persisted: number | null;
  deadLettered: number | null;
  rejected: number | null;
}

export interface Overview {
  from: string;
  to: string;
  traffic: RedMetrics | null;
  series: RedSeries | null;
  services: ServiceSummary[] | null;
  openIncidents: Incident[] | null;
  slos: Array<{
    name: string;
    service: string;
    objective: number;
    budget: SloStatus['budget'];
    alert: SloStatus['alert'];
  }> | null;
  telemetry: Freshness | null;
  pipeline: {
    spansAcceptedPerSecond: number | null;
    spansPersistedPerSecond: number | null;
    consumerLag: number | null;
    ingestLatencyP99Seconds: number | null;
  };
  errors: Record<string, string>;
}

export interface Fault {
  id: string;
  service: string;
  kind: 'latency' | 'error' | 'timeout' | 'unavailable';
  probability: number;
  latencyMs?: number;
  statusCode: number;
  routePrefix?: string;
  label?: string;
  createdAt: string;
  expiresAt?: string;
}

export interface TrafficRun {
  id: string;
  rps: number;
  durationSeconds: number;
  seed: number;
  startedAt: string;
  endsAt: string;
  stoppedAt: string | null;
  sent: number;
  responses: Record<string, number>;
  skipped: number;
}

export interface BenchmarkListing {
  name: string;
  benchmark: string | null;
  title: string | null;
  startedAt: string | null;
  summary: Record<string, unknown> | null;
  modifiedAt: string;
  valid: boolean;
}
