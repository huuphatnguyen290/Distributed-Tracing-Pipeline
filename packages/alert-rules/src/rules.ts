import type {
  FastAlertConfig,
  MultiWindowRule,
  SliResult,
  SliState,
} from '@tracepulse/slo-calculator';

export type Severity = 'warning' | 'high' | 'critical';

export const SEVERITY_RANK: Record<Severity, number> = { warning: 1, high: 2, critical: 3 };

export interface RuleEvaluation {
  ruleId: string;
  severity: Severity;
  satisfied: boolean;
  /** Consecutive satisfied evaluations needed before the rule qualifies. */
  requiredConsecutive: number;
  /** Data quality of the windows: anything but 'ok' can never satisfy a rule. */
  dataState: SliState;
  shortWindowMs: number;
  longWindowMs: number | null;
  shortBurnRate: number | null;
  longBurnRate: number | null;
  shortEligible: number;
  burnRateThreshold: number;
}

function worst(...states: SliState[]): SliState {
  const order: SliState[] = ['stale', 'no_data', 'insufficient_traffic', 'ok'];
  return order.find((s) => states.includes(s)) ?? 'ok';
}

const meets = (sli: SliResult, threshold: number) =>
  sli.burnRate !== null && sli.burnRate >= threshold;

/** Fast detection: one short window, a high burn rate and enough traffic to trust it. */
export function evaluateFastRule(short: SliResult, config: FastAlertConfig): RuleEvaluation {
  const state =
    short.state === 'ok' && short.eligible < config.minimumRequests
      ? 'insufficient_traffic'
      : short.state;
  return {
    ruleId: 'fast-burn',
    severity: 'critical',
    satisfied: state === 'ok' && meets(short, config.burnRateThreshold),
    requiredConsecutive: config.requiredConsecutiveEvaluations,
    dataState: state,
    shortWindowMs: config.shortWindowSeconds * 1000,
    longWindowMs: null,
    shortBurnRate: short.burnRate,
    longBurnRate: null,
    shortEligible: short.eligible,
    burnRateThreshold: config.burnRateThreshold,
  };
}

/**
 * Multi-window rule: the long window shows the budget is really being spent,
 * the short window shows it is still happening (so the alert resets quickly
 * once the problem stops). Both must exceed the burn-rate threshold.
 */
export function evaluateMultiWindowRule(
  short: SliResult,
  long: SliResult,
  rule: MultiWindowRule,
): RuleEvaluation {
  const shortState =
    short.state === 'ok' && short.eligible < rule.minimumRequests
      ? 'insufficient_traffic'
      : short.state;
  const state = worst(shortState, long.state === 'insufficient_traffic' ? 'ok' : long.state);
  return {
    ruleId: `${rule.severity}-${rule.longWindow / 1000}s-${rule.shortWindow / 1000}s`,
    severity: rule.severity,
    satisfied:
      state === 'ok' && meets(short, rule.burnRateThreshold) && meets(long, rule.burnRateThreshold),
    requiredConsecutive: rule.requiredConsecutiveEvaluations,
    dataState: state,
    shortWindowMs: rule.shortWindow,
    longWindowMs: rule.longWindow,
    shortBurnRate: short.burnRate,
    longBurnRate: long.burnRate,
    shortEligible: short.eligible,
    burnRateThreshold: rule.burnRateThreshold,
  };
}
