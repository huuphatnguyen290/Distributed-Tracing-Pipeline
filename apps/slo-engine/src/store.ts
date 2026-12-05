import type { ClickHouseClient } from '@tracepulse/clickhouse-client';
import type { AlertState, IncidentEvent } from '@tracepulse/alert-rules';
import type { AlertMessage } from './messages.js';

export interface EvaluationRow {
  evaluated_at: string;
  slo_name: string;
  window_seconds: number;
  source: string;
  state: string;
  eligible: number;
  bad: number;
  availability: number | null;
  burn_rate: number | null;
  staleness_seconds: number | null;
  query_ms: number;
}

export interface IncidentRow {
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

/** Everything the engine persists. An interface so the evaluator can be tested without ClickHouse. */
export interface EngineStore {
  loadStates(): Promise<AlertState[]>;
  saveState(state: AlertState): Promise<void>;
  saveEvaluations(rows: EvaluationRow[]): Promise<void>;
  saveIncident(row: IncidentRow): Promise<void>;
  saveEvents(events: Array<{ event: IncidentEvent; message: AlertMessage }>): Promise<void>;
  markPublished(messages: AlertMessage[]): Promise<void>;
  loadUnpublished(): Promise<AlertMessage[]>;
}

export const chTimestamp = (ms: number) =>
  new Date(ms).toISOString().replace('T', ' ').replace('Z', '');

/** Synchronous inserts: a resolved promise means ClickHouse has the rows. */
const SYNC = { async_insert: 0 } as const;

export class ClickHouseEngineStore implements EngineStore {
  constructor(private readonly client: ClickHouseClient) {}

  async loadStates(): Promise<AlertState[]> {
    const rows = await this.client
      .query({ query: 'SELECT state FROM alert_states FINAL', format: 'JSONEachRow' })
      .then((r) => r.json<{ state: string }>());
    return rows.map((r) => JSON.parse(r.state) as AlertState);
  }

  async saveState(state: AlertState): Promise<void> {
    await this.client.insert({
      table: 'alert_states',
      values: [
        {
          alert_key: state.alertKey,
          state: JSON.stringify(state),
          updated_at: chTimestamp(Date.now()),
        },
      ],
      format: 'JSONEachRow',
      clickhouse_settings: SYNC,
    });
  }

  async saveEvaluations(rows: EvaluationRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.client.insert({
      table: 'slo_evaluations',
      values: rows,
      format: 'JSONEachRow',
      clickhouse_settings: SYNC,
    });
  }

  async saveIncident(row: IncidentRow): Promise<void> {
    await this.client.insert({
      table: 'incidents',
      values: [row],
      format: 'JSONEachRow',
      clickhouse_settings: SYNC,
    });
  }

  async saveEvents(events: Array<{ event: IncidentEvent; message: AlertMessage }>): Promise<void> {
    if (events.length === 0) return;
    await this.client.insert({
      table: 'incident_events',
      values: events.map(({ event, message }) => ({
        event_id: event.eventId,
        incident_id: event.incidentId ?? '',
        alert_key: event.alertKey,
        type: event.type,
        severity: event.severity ?? '',
        notify: event.notify ? 1 : 0,
        at: chTimestamp(event.at),
        payload: JSON.stringify(message),
        published_at: null,
        version: chTimestamp(Date.now()),
      })),
      format: 'JSONEachRow',
      clickhouse_settings: SYNC,
    });
  }

  async markPublished(messages: AlertMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const now = Date.now();
    await this.client.insert({
      table: 'incident_events',
      values: messages.map((m) => ({
        event_id: m.eventId,
        incident_id: m.incidentId ?? '',
        alert_key: m.alertKey,
        type: m.type,
        severity: m.severity ?? '',
        notify: m.notify ? 1 : 0,
        at: chTimestamp(Date.parse(m.at)),
        payload: JSON.stringify(m),
        published_at: chTimestamp(now),
        version: chTimestamp(now),
      })),
      format: 'JSONEachRow',
      clickhouse_settings: SYNC,
    });
  }

  async loadUnpublished(): Promise<AlertMessage[]> {
    const rows = await this.client
      .query({
        query: `SELECT payload FROM incident_events FINAL
                WHERE published_at IS NULL AND at > now() - INTERVAL 1 DAY
                ORDER BY at`,
        format: 'JSONEachRow',
      })
      .then((r) => r.json<{ payload: string }>());
    return rows.map((r) => JSON.parse(r.payload) as AlertMessage);
  }
}
