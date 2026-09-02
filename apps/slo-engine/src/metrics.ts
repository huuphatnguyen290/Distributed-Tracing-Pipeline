import { Counter, Gauge, Histogram } from 'prom-client';
import { metricsRegistry } from '@tracepulse/shared';

const registers = [metricsRegistry];

/** SLO engine self-observability. Labels: SLO name and window only (bounded by config). */
export const engineMetrics = {
  evaluationDuration: new Histogram({
    name: 'slo_engine_evaluation_duration_seconds',
    help: 'Duration of one evaluation cycle over all SLOs',
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers,
  }),
  queryDuration: new Histogram({
    name: 'slo_engine_query_duration_seconds',
    help: 'ClickHouse SLI query duration by source',
    labelNames: ['source'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers,
  }),
  evaluationErrors: new Counter({
    name: 'slo_engine_evaluation_errors_total',
    help: 'Evaluation cycles that failed',
    registers,
  }),
  lastSuccess: new Gauge({
    name: 'slo_engine_last_success_timestamp_seconds',
    help: 'Unix time of the last successful evaluation',
    registers,
  }),
  schedulingDelay: new Gauge({
    name: 'slo_engine_scheduling_delay_seconds',
    help: 'How late the last evaluation started relative to its schedule',
    registers,
  }),
  freshness: new Gauge({
    name: 'slo_engine_telemetry_staleness_seconds',
    help: 'Seconds since the newest span was ingested (-1 when none)',
    registers,
  }),
  burnRate: new Gauge({
    name: 'slo_burn_rate',
    help: 'Current burn rate per SLO and window (absent when there is no data)',
    labelNames: ['slo', 'window'] as const,
    registers,
  }),
  availability: new Gauge({
    name: 'slo_availability_ratio',
    help: 'Good / eligible requests per SLO and window',
    labelNames: ['slo', 'window'] as const,
    registers,
  }),
  budgetRemaining: new Gauge({
    name: 'slo_error_budget_remaining_ratio',
    help: 'Remaining error budget over the SLO period (covered part only)',
    labelNames: ['slo'] as const,
    registers,
  }),
  incidentEvents: new Counter({
    name: 'slo_engine_incident_events_total',
    help: 'Incident transitions by type and severity',
    labelNames: ['type', 'severity'] as const,
    registers,
  }),
  openIncidents: new Gauge({
    name: 'slo_engine_open_incidents',
    help: 'Incidents currently firing or acknowledged',
    registers,
  }),
  publishFailures: new Counter({
    name: 'slo_engine_alert_publish_failures_total',
    help: 'Failed attempts to publish alert events to Kafka (retried)',
    registers,
  }),
  outboxSize: new Gauge({
    name: 'slo_engine_alert_outbox_size',
    help: 'Alert events waiting to be published',
    registers,
  }),
};
