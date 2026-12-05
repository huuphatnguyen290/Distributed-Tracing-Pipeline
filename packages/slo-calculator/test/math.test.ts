import { describe, expect, it } from 'vitest';
import {
  allowedErrorRate,
  budgetSpentInWindow,
  computeErrorBudget,
  computeSli,
  projectExhaustion,
} from '../src/math.js';

const DAY = 86_400_000;

describe('SLI and burn rate', () => {
  it('matches the worked example: 2% errors against 99.9% is a 20x burn', () => {
    const sli = computeSli({ eligible: 1000, bad: 20 }, { objective: 0.999 });
    expect(sli.allowedErrorRate).toBe(0.001);
    expect(sli.availability).toBeCloseTo(0.98, 12);
    expect(sli.observedErrorRate).toBeCloseTo(0.02, 12);
    expect(sli.burnRate).toBeCloseTo(20, 9);
    expect(sli.state).toBe('ok');
  });

  it('never reports an empty window as 100% available', () => {
    const sli = computeSli({ eligible: 0, bad: 0 }, { objective: 0.999 });
    expect(sli.state).toBe('no_data');
    expect(sli.availability).toBeNull();
    expect(sli.burnRate).toBeNull();
  });

  it('flags low traffic and stale telemetry instead of trusting them', () => {
    expect(
      computeSli({ eligible: 10, bad: 10 }, { objective: 0.99, minimumRequests: 50 }).state,
    ).toBe('insufficient_traffic');
    const stale = computeSli(
      { eligible: 500, bad: 0 },
      { objective: 0.99, stalenessSeconds: 300, maxStalenessSeconds: 60 },
    );
    expect(stale.state).toBe('stale');
    // Missing freshness information is also not "healthy".
    expect(
      computeSli({ eligible: 500, bad: 0 }, { objective: 0.99, stalenessSeconds: null }).state,
    ).toBe('stale');
  });

  it('clamps inconsistent counts', () => {
    const sli = computeSli({ eligible: 10, bad: 15 }, { objective: 0.9 });
    expect(sli.bad).toBe(10);
    expect(sli.availability).toBe(0);
  });

  it('rejects objectives outside (0, 1)', () => {
    expect(() => allowedErrorRate(1)).toThrow(RangeError);
    expect(() => allowedErrorRate(0)).toThrow(RangeError);
  });
});

describe('error budget', () => {
  it('is request based: 0.1% of the eligible requests may fail', () => {
    const budget = computeErrorBudget({ eligible: 1_000_000, bad: 250 }, 0.999, 30 * DAY, 30 * DAY);
    expect(budget.allowedBadRequests).toBeCloseTo(1000, 6);
    expect(budget.consumed).toBeCloseTo(0.25, 9);
    expect(budget.remaining).toBeCloseTo(0.75, 9);
    expect(budget.partialPeriod).toBe(false);
  });

  it('goes negative when overspent and marks partial periods', () => {
    const budget = computeErrorBudget({ eligible: 1000, bad: 3 }, 0.999, 30 * DAY, 2 * DAY);
    expect(budget.remaining).toBeCloseTo(-2, 9);
    expect(budget.partialPeriod).toBe(true);
    expect(budget.periodCoverage).toBeCloseTo(1 / 15, 9);
  });

  it('projects exhaustion from the burn rate and labels it as a projection', () => {
    // Half the budget left at 10x burn: 0.5 * 30d / 10 = 1.5 days.
    const projection = projectExhaustion(0.5, 10, 30 * DAY);
    expect(projection.remainingMs).toBeCloseTo(1.5 * DAY, 3);
    expect(projection.assumptions).toMatch(/Projection only/);
    expect(projectExhaustion(0.5, 0, 30 * DAY).remainingMs).toBeNull();
    expect(projectExhaustion(-0.1, 5, 30 * DAY).remainingMs).toBe(0);
  });

  it('relates window, burn rate and period: 14.4x for 1h spends 2% of 30d', () => {
    expect(budgetSpentInWindow(14.4, 3_600_000, 30 * DAY)).toBeCloseTo(0.02, 12);
    expect(budgetSpentInWindow(6, 6 * 3_600_000, 30 * DAY)).toBeCloseTo(0.05, 12);
    expect(budgetSpentInWindow(3, DAY, 30 * DAY)).toBeCloseTo(0.1, 12);
  });
});
