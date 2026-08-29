/**
 * Request-based SLI, error budget and burn-rate arithmetic.
 *
 * Availability here is "good requests / eligible requests" over a window. It
 * is not time-based uptime: a quiet hour with one failed request out of two is
 * 50% available, and an hour without requests has no availability at all.
 */
export interface WindowCounts {
  eligible: number;
  bad: number;
}

export type SliState = 'ok' | 'no_data' | 'insufficient_traffic' | 'stale';

export interface SliResult {
  state: SliState;
  eligible: number;
  good: number;
  bad: number;
  /** null when there were no eligible requests: zero traffic is not 100%. */
  availability: number | null;
  observedErrorRate: number | null;
  allowedErrorRate: number;
  /** Observed error rate divided by the allowed error rate. */
  burnRate: number | null;
}

export interface SliOptions {
  objective: number;
  /** Below this many eligible requests the result is reported but not trusted for alerting. */
  minimumRequests?: number;
  /** Seconds since the newest telemetry; above `maxStalenessSeconds` the window is stale. */
  stalenessSeconds?: number | null;
  maxStalenessSeconds?: number;
}

export function allowedErrorRate(objective: number): number {
  if (!(objective > 0 && objective < 1)) throw new RangeError('objective must be between 0 and 1');
  // Round away floating-point noise (1 - 0.999 = 0.0010000000000000009).
  return Number((1 - objective).toPrecision(12));
}

export function computeSli(counts: WindowCounts, options: SliOptions): SliResult {
  const allowed = allowedErrorRate(options.objective);
  const eligible = Math.max(0, counts.eligible);
  const bad = Math.min(Math.max(0, counts.bad), eligible);
  const observed = eligible === 0 ? null : bad / eligible;
  let state: SliState = 'ok';
  if (
    options.stalenessSeconds === null ||
    (options.stalenessSeconds !== undefined &&
      options.maxStalenessSeconds !== undefined &&
      options.stalenessSeconds > options.maxStalenessSeconds)
  ) {
    state = 'stale';
  } else if (eligible === 0) {
    state = 'no_data';
  } else if (eligible < (options.minimumRequests ?? 1)) {
    state = 'insufficient_traffic';
  }
  return {
    state,
    eligible,
    good: eligible - bad,
    bad,
    availability: observed === null ? null : 1 - observed,
    observedErrorRate: observed,
    allowedErrorRate: allowed,
    burnRate: observed === null ? null : observed / allowed,
  };
}

export interface ErrorBudget {
  /** Bad requests the objective permits for the requests seen so far. */
  allowedBadRequests: number;
  badRequests: number;
  /** 0..1 consumed so far; above 1 the budget is overspent. */
  consumed: number | null;
  /** 1 - consumed; negative when overspent. */
  remaining: number | null;
  /** Fraction of the SLO period actually covered by data (1 = full period). */
  periodCoverage: number;
  partialPeriod: boolean;
}

/**
 * Request-based error budget over the SLO period. When the environment has
 * not been running for a full period, `partialPeriod` is set and the figures
 * describe only the covered part, not a full 30-day history.
 */
export function computeErrorBudget(
  counts: WindowCounts,
  objective: number,
  periodMs: number,
  coveredMs: number,
): ErrorBudget {
  const allowedBad = allowedErrorRate(objective) * counts.eligible;
  const consumed = counts.eligible === 0 ? null : counts.bad / allowedBad;
  const coverage = Math.min(1, Math.max(0, coveredMs / periodMs));
  return {
    allowedBadRequests: allowedBad,
    badRequests: counts.bad,
    consumed,
    remaining: consumed === null ? null : 1 - consumed,
    periodCoverage: coverage,
    partialPeriod: coverage < 1,
  };
}

export interface ExhaustionProjection {
  /** Milliseconds until the remaining budget is spent; null when it is not being consumed. */
  remainingMs: number | null;
  assumptions: string;
}

/**
 * Projected time to exhaust the remaining budget at a given burn rate. A
 * burn rate of 1 spends exactly the whole budget over one period, so the
 * remaining fraction lasts `remaining * period / burnRate`.
 */
export function projectExhaustion(
  remaining: number | null,
  burnRate: number | null,
  periodMs: number,
): ExhaustionProjection {
  const assumptions =
    'Projection only: assumes the current burn rate and traffic mix continue unchanged; it is not a forecast.';
  if (remaining === null || burnRate === null || burnRate <= 0)
    return { remainingMs: null, assumptions };
  if (remaining <= 0) return { remainingMs: 0, assumptions };
  return { remainingMs: (remaining * periodMs) / burnRate, assumptions };
}

/**
 * Fraction of the period's budget a burn rate spends within a window:
 * burnRate * window / period. E.g. 14.4x for 1h of a 30d SLO spends 2%.
 */
export function budgetSpentInWindow(burnRate: number, windowMs: number, periodMs: number): number {
  return (burnRate * windowMs) / periodMs;
}

/** The sliding windows reported for every SLO. */
export const STANDARD_WINDOWS = [
  { label: '30s', ms: 30_000 },
  { label: '1m', ms: 60_000 },
  { label: '5m', ms: 300_000 },
  { label: '30m', ms: 1_800_000 },
  { label: '1h', ms: 3_600_000 },
  { label: '6h', ms: 21_600_000 },
  { label: '24h', ms: 86_400_000 },
  { label: '30d', ms: 2_592_000_000 },
] as const;
