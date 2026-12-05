import { describe, expect, it } from 'vitest';
import { AcknowledgeError, acknowledge, evaluate, initialState } from '../src/incidents.js';
import type { AlertState, IncidentEvent } from '../src/incidents.js';
import type { RuleEvaluation, Severity } from '../src/rules.js';

const config = { resolveAfterEvaluations: 3, cooldownMs: 60_000 };

function rule(
  satisfied: boolean,
  severity: Severity = 'critical',
  extra: Partial<RuleEvaluation> = {},
): RuleEvaluation {
  return {
    ruleId: `${severity}-rule`,
    severity,
    satisfied,
    requiredConsecutive: 2,
    dataState: 'ok',
    shortWindowMs: 30_000,
    longWindowMs: null,
    shortBurnRate: satisfied ? 40 : 0.5,
    longBurnRate: null,
    shortEligible: 200,
    burnRateThreshold: 20,
    ...extra,
  };
}

/** Run a sequence of evaluations 5 s apart, collecting every event. */
function run(
  steps: RuleEvaluation[][],
  start: AlertState = initialState('checkout-availability'),
  t0 = 1_000_000,
) {
  let state = start;
  const events: IncidentEvent[] = [];
  steps.forEach((rules, i) => {
    const result = evaluate(state, rules, t0 + i * 5000, config);
    state = result.state;
    events.push(...result.events);
  });
  return { state, events };
}

describe('incident state machine', () => {
  it('goes NORMAL -> PENDING -> FIRING after consecutive evaluations', () => {
    const { state, events } = run([[rule(true)], [rule(true)]]);
    expect(events.map((e) => [e.type, e.status, e.notify])).toEqual([
      ['pending', 'PENDING', false],
      ['firing', 'FIRING', true],
    ]);
    expect(state.incidentId).toBe('inc-checkout-availability-1000000');
    expect(state.conditionSince).toBe(1_000_000);
    expect(state.firedAt).toBe(1_005_000);
  });

  it('clears a pending alert that does not persist', () => {
    const { state, events } = run([[rule(true)], [rule(false)]]);
    expect(events.map((e) => e.type)).toEqual(['pending', 'cleared']);
    expect(state.status).toBe('NORMAL');
    expect(state.conditionSince).toBeNull();
  });

  it('does not notify again on every evaluation while firing', () => {
    const { events } = run(Array.from({ length: 10 }, () => [rule(true)]));
    expect(events.filter((e) => e.notify)).toHaveLength(1);
  });

  it('escalates to a higher severity and pages again', () => {
    const warning = rule(true, 'warning', { requiredConsecutive: 1 });
    const crit = rule(true, 'critical', { requiredConsecutive: 1 });
    const { state, events } = run([
      [warning, rule(false)],
      [warning, crit],
    ]);
    expect(events.map((e) => [e.type, e.severity])).toEqual([
      ['firing', 'warning'],
      ['escalated', 'critical'],
    ]);
    expect(state.severity).toBe('critical');
  });

  it('resolves after enough clean evaluations and records the peak burn', () => {
    const { state, events } = run([
      [rule(true, 'critical', { shortBurnRate: 30 })],
      [rule(true, 'critical', { shortBurnRate: 58 })],
      [rule(true, 'critical', { shortBurnRate: 45 })],
      [rule(false)],
      [rule(false)],
      [rule(false)],
    ]);
    expect(events.map((e) => e.type)).toEqual(['pending', 'firing', 'resolved']);
    expect(state.status).toBe('RESOLVED');
    expect(state.peakBurnRate).toBe(58);
    expect(state.resolvedAt).toBe(1_025_000);
  });

  it('holds an open incident while telemetry is missing', () => {
    const stale = rule(false, 'critical', { dataState: 'stale', shortBurnRate: null });
    const { state, events } = run([[rule(true)], [rule(true)], [stale], [stale], [stale], [stale]]);
    expect(state.status).toBe('FIRING');
    expect(events.map((e) => e.type)).toEqual(['pending', 'firing']);
  });

  it('reopens the same incident when it relapses within the cooldown', () => {
    const fired = run([[rule(true)], [rule(true)], [rule(false)], [rule(false)], [rule(false)]]);
    const relapse = run([[rule(true)], [rule(true)]], fired.state, 1_030_000);
    expect(relapse.events.map((e) => e.type)).toEqual(['reopened']);
    expect(relapse.state.incidentId).toBe(fired.state.incidentId);

    const later = run([[rule(true)], [rule(true)]], fired.state, 2_000_000);
    expect(later.events.map((e) => e.type)).toEqual(['firing']);
    expect(later.state.incidentId).not.toBe(fired.state.incidentId);
  });

  it('acknowledges idempotently and keeps the incident open', () => {
    const fired = run([[rule(true)], [rule(true)]]).state;
    const first = acknowledge(fired, fired.incidentId!, 'oncall', 1_010_000);
    expect(first.state.status).toBe('ACKNOWLEDGED');
    expect(first.events.map((e) => [e.type, e.notify])).toEqual([['acknowledged', false]]);
    const again = acknowledge(first.state, fired.incidentId!, 'oncall', 1_020_000);
    expect(again.events).toEqual([]);
    expect(again.state.acknowledgedAt).toBe(1_010_000);
    expect(() => acknowledge(fired, 'inc-other', 'x', 0)).toThrow(AcknowledgeError);
    expect(() => acknowledge(initialState('k'), 'inc-x', 'x', 0)).toThrow(AcknowledgeError);
  });

  it('produces identical event IDs when the same evaluations are replayed', () => {
    const steps = [[rule(true)], [rule(true)], [rule(false)], [rule(false)], [rule(false)]];
    expect(run(steps).events.map((e) => e.eventId)).toEqual(
      run(steps).events.map((e) => e.eventId),
    );
    expect(new Set(run(steps).events.map((e) => e.eventId)).size).toBe(3);
  });

  it('does not mutate the previous state', () => {
    const start = initialState('k');
    const snapshot = structuredClone(start);
    evaluate(start, [rule(true)], 0, config);
    expect(start).toEqual(snapshot);
  });
});
