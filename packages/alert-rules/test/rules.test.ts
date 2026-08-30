import { describe, expect, it } from 'vitest';
import { computeSli } from '@tracepulse/slo-calculator';
import { evaluateFastRule, evaluateMultiWindowRule } from '../src/rules.js';

const fast = {
  enabled: true,
  evaluationIntervalSeconds: 5,
  shortWindowSeconds: 30,
  burnRateThreshold: 20,
  minimumRequests: 50,
  requiredConsecutiveEvaluations: 2,
};
const critical = {
  severity: 'critical' as const,
  longWindow: 3_600_000,
  shortWindow: 300_000,
  burnRateThreshold: 14.4,
  minimumRequests: 20,
  requiredConsecutiveEvaluations: 1,
};
const sli = (eligible: number, bad: number, extra = {}) =>
  computeSli({ eligible, bad }, { objective: 0.999, ...extra });

describe('fast burn rule', () => {
  it('fires on a high burn rate with enough traffic', () => {
    // 5% errors = 50x burn.
    expect(evaluateFastRule(sli(200, 10), fast)).toMatchObject({
      satisfied: true,
      dataState: 'ok',
      severity: 'critical',
    });
  });

  it('does not fire below the threshold', () => {
    // 1% errors = 10x burn < 20x.
    expect(evaluateFastRule(sli(1000, 10), fast).satisfied).toBe(false);
  });

  it('requires minimum traffic', () => {
    const result = evaluateFastRule(sli(20, 20), fast);
    expect(result).toMatchObject({ satisfied: false, dataState: 'insufficient_traffic' });
  });

  it('never fires on stale data', () => {
    const result = evaluateFastRule(
      sli(500, 500, { stalenessSeconds: 600, maxStalenessSeconds: 60 }),
      fast,
    );
    expect(result).toMatchObject({ satisfied: false, dataState: 'stale' });
  });
});

describe('multi-window rule', () => {
  it('needs both windows above the threshold', () => {
    expect(evaluateMultiWindowRule(sli(1000, 20), sli(10_000, 200), critical).satisfied).toBe(true);
    // A burst that is already over: long window hot, short window recovered.
    expect(evaluateMultiWindowRule(sli(1000, 0), sli(10_000, 200), critical).satisfied).toBe(false);
    // A brand-new burst not yet significant over the long window.
    expect(evaluateMultiWindowRule(sli(1000, 20), sli(100_000, 200), critical).satisfied).toBe(
      false,
    );
  });

  it('uses a stable rule ID derived from its windows', () => {
    expect(evaluateMultiWindowRule(sli(10, 0), sli(10, 0), critical).ruleId).toBe(
      'critical-3600s-300s',
    );
  });

  it('reports missing data in either window', () => {
    expect(evaluateMultiWindowRule(sli(0, 0), sli(100, 1), critical).dataState).toBe('no_data');
  });
});
