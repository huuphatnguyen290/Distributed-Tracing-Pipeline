import type { IncidentEvent } from '@tracepulse/alert-rules';

/**
 * The message written to `observability.alerts` for every incident
 * transition. Delivery is at-least-once; `eventId` is stable per transition so
 * receivers can drop repeats.
 */
export interface AlertMessage {
  schema: 'tracepulse.alert.v1';
  eventId: string;
  type: IncidentEvent['type'];
  notify: boolean;
  incidentId: string | null;
  alertKey: string;
  kind: 'slo' | 'telemetry';
  sloName: string | null;
  service: string | null;
  severity: string | null;
  status: string;
  /** When the breach condition was first satisfied. */
  conditionSince: string | null;
  /** When the engine made this transition. */
  at: string;
  objective: number | null;
  observed: {
    windowSeconds: number;
    eligible: number;
    availability: number | null;
    errorRate: number | null;
    burnRate: number | null;
  } | null;
  peakBurnRate: number | null;
  title: string;
  text: string;
  url: string;
}

const pct = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(digits)}%`;

/** Human-readable notification text in the format from the alerting spec. */
export function formatAlertText(m: Omit<AlertMessage, 'text' | 'title'>): {
  title: string;
  text: string;
} {
  const label = (m.severity ?? 'info').toUpperCase();
  const what =
    m.kind === 'telemetry'
      ? 'Telemetry pipeline is not delivering data'
      : `${m.sloName} ${m.type === 'resolved' ? 'recovered' : 'breach'}`;
  const title = `${m.type === 'resolved' ? 'RESOLVED' : label}: ${what}`;
  const lines = [title, ''];
  if (m.service) lines.push(`Service: ${m.service}`);
  if (m.objective !== null) lines.push(`SLO target: ${pct(m.objective, 1)}`);
  if (m.observed) {
    lines.push(`Observed availability: ${pct(m.observed.availability)}`);
    lines.push(`Observed error rate: ${pct(m.observed.errorRate)}`);
    lines.push(
      `Error budget burn rate: ${m.observed.burnRate === null ? 'n/a' : `${m.observed.burnRate.toFixed(1)}x`}`,
    );
    lines.push(
      `Evaluation window: ${m.observed.windowSeconds} seconds (${m.observed.eligible} requests)`,
    );
  }
  if (m.peakBurnRate) lines.push(`Peak burn rate: ${m.peakBurnRate.toFixed(1)}x`);
  lines.push(
    `Status: ${m.type === 'resolved' ? 'RESOLVED' : m.type === 'reopened' || m.type === 'escalated' ? `FIRING (${m.type})` : m.status}`,
  );
  lines.push(`Incident: ${m.incidentId ?? 'n/a'}`);
  lines.push(m.url);
  return { title, text: lines.join('\n') };
}
