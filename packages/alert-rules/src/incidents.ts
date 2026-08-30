import { SEVERITY_RANK } from './rules.js';
import type { RuleEvaluation, Severity } from './rules.js';

export type AlertStatus = 'NORMAL' | 'PENDING' | 'FIRING' | 'ACKNOWLEDGED' | 'RESOLVED';

/**
 * State of one alert group (one SLO). Plain data, so it can be persisted and
 * restored: the same inputs always produce the same transitions and IDs.
 */
export interface AlertState {
  alertKey: string;
  status: AlertStatus;
  incidentId: string | null;
  severity: Severity | null;
  /** Consecutive satisfied evaluations per rule. */
  streaks: Record<string, number>;
  /** Evaluations in a row with no rule satisfied while an incident is open. */
  clearStreak: number;
  /** First evaluation at which a condition was satisfied (start of the breach). */
  conditionSince: number | null;
  firedAt: number | null;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
  resolvedAt: number | null;
  peakBurnRate: number | null;
  /** Count of events per type in the current incident, for stable event IDs. */
  eventCounts: Record<string, number>;
}

export type IncidentEventType =
  'pending' | 'cleared' | 'firing' | 'reopened' | 'escalated' | 'acknowledged' | 'resolved';

export interface IncidentEvent {
  /** Stable: re-processing the same transition yields the same ID, so delivery can dedupe. */
  eventId: string;
  type: IncidentEventType;
  alertKey: string;
  incidentId: string | null;
  severity: Severity | null;
  at: number;
  /** Whether this transition pages anyone. Pending/cleared/acknowledged do not. */
  notify: boolean;
  status: AlertStatus;
  conditionSince: number | null;
  peakBurnRate: number | null;
  /** Rules that qualified (or were satisfied) at this evaluation. */
  rules: RuleEvaluation[];
}

export interface StateMachineConfig {
  resolveAfterEvaluations: number;
  cooldownMs: number;
}

export function initialState(alertKey: string): AlertState {
  return {
    alertKey,
    status: 'NORMAL',
    incidentId: null,
    severity: null,
    streaks: {},
    clearStreak: 0,
    conditionSince: null,
    firedAt: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    peakBurnRate: null,
    eventCounts: {},
  };
}

const isOpen = (s: AlertStatus) => s === 'FIRING' || s === 'ACKNOWLEDGED';

function emit(
  state: AlertState,
  type: IncidentEventType,
  at: number,
  rules: RuleEvaluation[],
  notify: boolean,
): IncidentEvent {
  const n = (state.eventCounts[type] ?? 0) + 1;
  state.eventCounts[type] = n;
  const scope = state.incidentId ?? `${state.alertKey}@${state.conditionSince ?? at}`;
  return {
    eventId: `${scope}:${type}:${n}`,
    type,
    alertKey: state.alertKey,
    incidentId: state.incidentId,
    severity: state.severity,
    at,
    notify,
    status: state.status,
    conditionSince: state.conditionSince,
    peakBurnRate: state.peakBurnRate,
    rules,
  };
}

/** Incident IDs derive from the alert and the breach start, so a restarted engine reproduces them. */
export function incidentIdFor(alertKey: string, conditionSince: number): string {
  return `inc-${alertKey.replace(/[^a-z0-9-]/gi, '-')}-${conditionSince}`;
}

/**
 * Advance one alert group by one evaluation.
 *
 * - A rule qualifies after `requiredConsecutive` satisfied evaluations in a row.
 * - Any satisfied rule moves NORMAL to PENDING; a qualifying rule fires.
 * - While open, a higher-severity rule escalates (and re-pages); repeated
 *   evaluations of the same condition emit nothing.
 * - An open incident resolves after `resolveAfterEvaluations` clean
 *   evaluations. Missing or stale telemetry is not clean: it holds the state.
 * - A breach within `cooldownMs` of resolution reopens the same incident.
 */
export function evaluate(
  previous: AlertState,
  rules: RuleEvaluation[],
  now: number,
  config: StateMachineConfig,
): { state: AlertState; events: IncidentEvent[] } {
  const state: AlertState = structuredClone(previous);
  const events: IncidentEvent[] = [];

  const satisfied = rules.filter((r) => r.satisfied);
  for (const rule of rules)
    state.streaks[rule.ruleId] = rule.satisfied ? (state.streaks[rule.ruleId] ?? 0) + 1 : 0;
  const qualifying = satisfied.filter(
    (r) => (state.streaks[r.ruleId] ?? 0) >= r.requiredConsecutive,
  );
  const dataMissing =
    rules.length > 0 && rules.every((r) => r.dataState === 'stale' || r.dataState === 'no_data');
  const burn = Math.max(0, ...satisfied.map((r) => r.shortBurnRate ?? 0));

  if (
    satisfied.length > 0 &&
    (state.status === 'NORMAL' || state.status === 'RESOLVED') &&
    state.conditionSince === null
  ) {
    state.conditionSince = now;
  }

  if (qualifying.length > 0) {
    const severity = qualifying.reduce<Severity>(
      (max, r) => (SEVERITY_RANK[r.severity] > SEVERITY_RANK[max] ? r.severity : max),
      'warning',
    );
    state.clearStreak = 0;
    state.peakBurnRate = Math.max(state.peakBurnRate ?? 0, burn);

    if (state.status === 'NORMAL' || state.status === 'PENDING' || state.status === 'RESOLVED') {
      const reopen =
        state.status === 'RESOLVED' &&
        state.resolvedAt !== null &&
        now - state.resolvedAt < config.cooldownMs;
      if (!reopen) {
        state.incidentId = incidentIdFor(state.alertKey, state.conditionSince ?? now);
        state.eventCounts = {};
        state.firedAt = now;
        state.acknowledgedAt = null;
        state.acknowledgedBy = null;
        state.peakBurnRate = burn;
      }
      state.resolvedAt = null;
      state.severity = severity;
      state.status = 'FIRING';
      events.push(emit(state, reopen ? 'reopened' : 'firing', now, qualifying, true));
    } else if (SEVERITY_RANK[severity] > SEVERITY_RANK[state.severity ?? 'warning']) {
      state.severity = severity;
      state.status = 'FIRING';
      events.push(emit(state, 'escalated', now, qualifying, true));
    }
    return { state, events };
  }

  if (satisfied.length > 0) {
    // Breaching but not yet for long enough. A resolved incident stays
    // RESOLVED here so a quick relapse can still reopen it within cooldown.
    state.clearStreak = 0;
    if (state.status === 'NORMAL') {
      state.status = 'PENDING';
      events.push(emit(state, 'pending', now, satisfied, false));
    }
    return { state, events };
  }

  // Nothing satisfied.
  if (isOpen(state.status)) {
    if (dataMissing) return { state, events }; // never resolve on missing telemetry
    state.clearStreak++;
    if (state.clearStreak >= config.resolveAfterEvaluations) {
      state.status = 'RESOLVED';
      state.resolvedAt = now;
      state.conditionSince = null;
      state.clearStreak = 0;
      events.push(emit(state, 'resolved', now, [], true));
    }
  } else if (state.status === 'PENDING') {
    events.push(emit({ ...state, status: 'NORMAL' }, 'cleared', now, [], false));
    state.status = 'NORMAL';
    state.conditionSince = null;
  } else if (state.status === 'RESOLVED') {
    state.conditionSince = null;
  }
  return { state, events };
}

export class AcknowledgeError extends Error {}

/** Acknowledge the open incident. Repeating an acknowledgement is a no-op. */
export function acknowledge(
  previous: AlertState,
  incidentId: string,
  by: string,
  now: number,
): { state: AlertState; events: IncidentEvent[] } {
  if (previous.incidentId !== incidentId) throw new AcknowledgeError('unknown incident');
  if (previous.status === 'ACKNOWLEDGED') return { state: previous, events: [] };
  if (previous.status !== 'FIRING')
    throw new AcknowledgeError(`incident is ${previous.status.toLowerCase()}`);
  const state: AlertState = structuredClone(previous);
  state.status = 'ACKNOWLEDGED';
  state.acknowledgedAt = now;
  state.acknowledgedBy = by;
  return { state, events: [emit(state, 'acknowledged', now, [], false)] };
}
