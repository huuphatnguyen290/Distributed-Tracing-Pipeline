import type { ClickHouseClient } from '@clickhouse/client';
import { rangeParams, select } from './query.js';
import type { TimeRange } from './query.js';

/**
 * Read side of the SLO engine's state: incident history, the transition log,
 * delivery attempts and burn-rate history. The engine writes new versions of
 * rows instead of updating them, so every read picks the latest version.
 */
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

interface IncidentRow {
  incident_id: string;
  alert_key: string;
  slo_name: string;
  service_name: string;
  kind: string;
  severity: string;
  status: string;
  condition_started_at: string;
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string;
  resolved_at: string | null;
  peak_burn_rate: number;
  summary: string;
  updated_at: string;
}

/** ClickHouse DateTime64 text ('2026-01-01 10:00:00.000') to ISO 8601. */
export const isoTime = (value: string): string => `${value.replace(' ', 'T')}Z`;
const isoOrNull = (value: string | null): string | null => (value ? isoTime(value) : null);

const toIncident = (r: IncidentRow): Incident => ({
  incidentId: r.incident_id,
  alertKey: r.alert_key,
  slo: r.slo_name,
  service: r.service_name,
  kind: r.kind,
  severity: r.severity,
  status: r.status,
  conditionStartedAt: isoTime(r.condition_started_at),
  createdAt: isoTime(r.created_at),
  acknowledgedAt: isoOrNull(r.acknowledged_at),
  acknowledgedBy: r.acknowledged_by || null,
  resolvedAt: isoOrNull(r.resolved_at),
  peakBurnRate: r.peak_burn_rate,
  summary: r.summary,
  updatedAt: isoTime(r.updated_at),
});

export interface IncidentFilter {
  range: TimeRange;
  status?: 'open' | 'resolved';
  service?: string;
  slo?: string;
  limit?: number;
}

export async function listIncidents(
  client: ClickHouseClient,
  filter: IncidentFilter,
): Promise<Incident[]> {
  const params: Record<string, unknown> = {
    ...rangeParams(filter.range),
    limit: Math.min(filter.limit ?? 100, 500),
  };
  const where = ['created_at >= {from:DateTime64(3)}', 'created_at < {to:DateTime64(3)}'];
  if (filter.status === 'open') where.push("status != 'RESOLVED'");
  if (filter.status === 'resolved') where.push("status = 'RESOLVED'");
  if (filter.service) {
    where.push('service_name = {service:String}');
    params.service = filter.service;
  }
  if (filter.slo) {
    where.push('slo_name = {slo:String}');
    params.slo = filter.slo;
  }
  // The newest version of each incident, filtered after collapsing so an
  // incident that has since resolved never shows as open.
  const rows = await select<IncidentRow>(
    client,
    `SELECT * FROM (
       SELECT * FROM incidents ORDER BY updated_at DESC LIMIT 1 BY incident_id
     )
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC
     LIMIT {limit:UInt32}`,
    params,
  );
  return rows.map(toIncident);
}

export async function getIncident(
  client: ClickHouseClient,
  incidentId: string,
): Promise<Incident | null> {
  const rows = await select<IncidentRow>(
    client,
    `SELECT * FROM incidents WHERE incident_id = {id:String} ORDER BY updated_at DESC LIMIT 1`,
    { id: incidentId },
  );
  return rows[0] ? toIncident(rows[0]) : null;
}

export interface IncidentEventRecord {
  eventId: string;
  type: string;
  severity: string | null;
  notify: boolean;
  at: string;
  publishedAt: string | null;
  payload: unknown;
}

/** Transition log of an incident, oldest first. */
export async function incidentEvents(
  client: ClickHouseClient,
  incidentId: string,
): Promise<IncidentEventRecord[]> {
  const rows = await select<{
    event_id: string;
    type: string;
    severity: string;
    notify: number;
    at: string;
    published_at: string | null;
    payload: string;
  }>(
    client,
    `SELECT event_id, type, severity, notify, at, published_at, payload
     FROM incident_events
     WHERE incident_id = {id:String}
     ORDER BY version DESC
     LIMIT 1 BY event_id`,
    { id: incidentId },
  );
  return rows
    .map((r) => ({
      eventId: r.event_id,
      type: r.type,
      severity: r.severity || null,
      notify: r.notify === 1,
      at: isoTime(r.at),
      publishedAt: isoOrNull(r.published_at),
      payload: JSON.parse(r.payload) as unknown,
    }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.eventId.localeCompare(b.eventId));
}

export interface DeliveryAttempt {
  eventId: string;
  channel: string;
  attempt: number;
  outcome: string;
  error: string | null;
  attemptedAt: string;
  latencyMs: number;
}

export async function incidentDeliveries(
  client: ClickHouseClient,
  incidentId: string,
): Promise<DeliveryAttempt[]> {
  const rows = await select<{
    event_id: string;
    channel: string;
    attempt: number;
    outcome: string;
    error: string;
    attempted_at: string;
    latency_ms: number;
  }>(
    client,
    `SELECT event_id, channel, attempt, outcome, error, attempted_at, latency_ms
     FROM notification_deliveries
     WHERE incident_id = {id:String}
     ORDER BY attempted_at
     LIMIT 1000`,
    { id: incidentId },
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    channel: r.channel,
    attempt: r.attempt,
    outcome: r.outcome,
    error: r.error || null,
    attemptedAt: isoTime(r.attempted_at),
    latencyMs: r.latency_ms,
  }));
}

export interface BurnRatePoint {
  time: string;
  windowSeconds: number;
  burnRate: number | null;
  availability: number | null;
  eligible: number;
  state: string;
}

/**
 * Burn-rate history as the engine computed it at each evaluation, per window.
 * Bucketed (last value per bucket) so a long range stays a bounded series.
 */
export async function burnRateHistory(
  client: ClickHouseClient,
  slo: string,
  range: TimeRange,
  stepSeconds: number,
): Promise<BurnRatePoint[]> {
  const rows = await select<{
    bucket: string;
    window_seconds: number;
    burn_rate: number | null;
    availability: number | null;
    eligible: string;
    state: string;
  }>(
    client,
    `SELECT
       toStartOfInterval(evaluated_at, INTERVAL {step:UInt32} SECOND) AS bucket,
       window_seconds,
       argMax(burn_rate, evaluated_at) AS burn_rate,
       argMax(availability, evaluated_at) AS availability,
       argMax(eligible, evaluated_at) AS eligible,
       argMax(state, evaluated_at) AS state
     FROM slo_evaluations
     WHERE slo_name = {slo:String}
       AND evaluated_at >= {from:DateTime64(3)} AND evaluated_at < {to:DateTime64(3)}
     GROUP BY bucket, window_seconds
     ORDER BY bucket, window_seconds
     LIMIT 20000`,
    { ...rangeParams(range), slo, step: Math.max(1, Math.round(stepSeconds)) },
  );
  return rows.map((r) => ({
    time: isoTime(r.bucket),
    windowSeconds: r.window_seconds,
    burnRate: r.burn_rate,
    availability: r.availability,
    eligible: Number(r.eligible),
    state: r.state,
  }));
}
