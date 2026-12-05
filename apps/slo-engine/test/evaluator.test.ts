import { describe, expect, it } from 'vitest';
import type { AlertState } from '@tracepulse/alert-rules';
import type { TelemetryFreshness, WindowCount } from '@tracepulse/clickhouse-client';
import { createLogger } from '@tracepulse/shared';
import { parseSloFile } from '@tracepulse/slo-calculator';
import { SloEngine, TELEMETRY_ALERT_KEY } from '../src/evaluator.js';
import type { AlertMessage } from '../src/messages.js';
import type { EngineStore, EvaluationRow, IncidentRow } from '../src/store.js';

const config = parseSloFile({
  slos: [
    {
      name: 'checkout-availability',
      service: 'api-gateway',
      route: '/api/checkout',
      objective: 0.999,
      type: 'availability',
    },
  ],
  alerting: {
    fastAlert: {
      evaluationIntervalSeconds: 5,
      shortWindowSeconds: 30,
      burnRateThreshold: 20,
      minimumRequests: 50,
      requiredConsecutiveEvaluations: 2,
    },
    alerts: [
      { severity: 'critical', longWindow: '1h', shortWindow: '5m', burnRateThreshold: 14.4 },
    ],
    resolveAfterEvaluations: 3,
    cooldownSeconds: 60,
    maxTelemetryStalenessSeconds: 60,
  },
});

class MemoryStore implements EngineStore {
  states = new Map<string, AlertState>();
  evaluations: EvaluationRow[] = [];
  incidents: IncidentRow[] = [];
  events: AlertMessage[] = [];
  published = new Set<string>();
  async loadStates() {
    return [...this.states.values()];
  }
  async saveState(state: AlertState) {
    this.states.set(state.alertKey, structuredClone(state));
  }
  async saveEvaluations(rows: EvaluationRow[]) {
    this.evaluations.push(...rows);
  }
  async saveIncident(row: IncidentRow) {
    this.incidents.push(row);
  }
  async saveEvents(events: Array<{ message: AlertMessage }>) {
    this.events.push(...events.map((e) => e.message));
  }
  async markPublished(messages: AlertMessage[]) {
    for (const m of messages) this.published.add(m.eventId);
  }
  async loadUnpublished() {
    return this.events.filter((e) => !this.published.has(e.eventId));
  }
}

/**
 * Simulated traffic: `rps` requests per second; while a failure is active a
 * fraction `errorRate` of them fail. Window counts only include the part of
 * the failure inside the window, as real sliding windows would.
 */
function harness(store = new MemoryStore()) {
  const traffic = { rps: 10, errorRate: 0, onset: 0, until: Infinity };
  const freshness: TelemetryFreshness = {
    newestIngestedAt: 'x',
    stalenessSeconds: 1,
    recentSpans: 1000,
  };
  const sent: AlertMessage[] = [];
  let failPublish = false;
  let clock = 1_800_000_000_000;
  const counts = (windows: number[], source: 'raw' | 'rollup'): WindowCount[] =>
    windows.map((windowMs) => {
      const eligible = Math.round((traffic.rps * windowMs) / 1000);
      const overlap = Math.max(
        0,
        Math.min(clock, traffic.until) - Math.max(clock - windowMs, traffic.onset),
      );
      const bad = Math.round((traffic.rps * traffic.errorRate * overlap) / 1000);
      return { windowMs, eligible, bad, source };
    });
  const engine = new SloEngine(
    config,
    {
      queries: {
        raw: async (_s, windows) => counts(windows, 'raw'),
        rollup: async (_s, windows) => counts(windows, 'rollup'),
        dataSince: async () => new Date(clock - 2 * 86_400_000),
        freshness: async () => ({ ...freshness }),
      },
      store,
      publisher: {
        async publish(messages) {
          if (failPublish) throw new Error('kafka unavailable');
          sent.push(...messages);
        },
        async close() {},
      },
      logger: createLogger({ service: 'test', level: 'silent' }),
      clock: () => clock,
    },
    { rawWindowMaxMs: 3_600_000, longWindowCacheMs: 0, dashboardUrl: 'http://dash' },
  );
  return {
    engine,
    store,
    traffic,
    freshness,
    sent,
    fail(rate: number) {
      Object.assign(traffic, { errorRate: rate, onset: clock, until: Infinity });
    },
    recover() {
      traffic.until = clock;
    },
    setPublishFailure: (v: boolean) => (failPublish = v),
    async tick(n = 1) {
      for (let i = 0; i < n; i++) {
        await engine.evaluateOnce();
        clock += 5000;
      }
    },
  };
}

describe('SloEngine', () => {
  it('computes every window and stores the evaluation rows', async () => {
    const h = harness();
    await h.engine.init();
    await h.tick();
    const status = h.engine.status();
    const slo = status.slos[0]!;
    expect(slo.windows.map((w) => w.label)).toEqual([
      '30s',
      '1m',
      '5m',
      '30m',
      '1h',
      '6h',
      '24h',
      '30d',
    ]);
    expect(slo.windows.find((w) => w.label === '30s')).toMatchObject({
      source: 'raw',
      sli: { eligible: 300, availability: 1 },
    });
    expect(slo.windows.find((w) => w.label === '30d')!.source).toBe('rollup');
    expect(slo.budget).toMatchObject({ partialPeriod: true, remaining: 1 });
    expect(slo.alert.status).toBe('NORMAL');
    expect(h.store.evaluations).toHaveLength(8);
  });

  it('pages once for a sustained 5% failure rate and resolves after recovery', async () => {
    const h = harness();
    await h.engine.init();
    await h.tick(2);
    // 5% failing: the 30 s window crosses 20x burn ~12 s after onset; two
    // consecutive evaluations later the incident fires.
    h.fail(0.05);
    await h.tick(5);
    expect(h.sent.filter((m) => m.notify).map((m) => m.type)).toEqual(['firing']);
    const firing = h.sent.find((m) => m.type === 'firing')!;
    expect(firing).toMatchObject({
      severity: 'critical',
      sloName: 'checkout-availability',
      service: 'api-gateway',
    });
    expect(firing.observed).toMatchObject({ windowSeconds: 30, eligible: 300 });
    expect(firing.observed!.burnRate).toBeCloseTo(33.33, 1);
    expect(firing.text).toContain('Observed availability: 96.67%');
    expect(firing.text).toContain('Error budget burn rate: 33.3x');

    h.recover();
    // Failures age out of the 30 s window, then three clean evaluations resolve it.
    await h.tick(10);
    expect(h.sent.filter((m) => m.notify).map((m) => m.type)).toEqual(['firing', 'resolved']);
    const incident = h.store.incidents.at(-1)!;
    expect(incident).toMatchObject({ status: 'RESOLVED', kind: 'slo' });
    expect(incident.peak_burn_rate).toBeGreaterThan(33);
  });

  it('ignores a high burn rate on too little traffic', async () => {
    const h = harness();
    h.traffic.rps = 1; // 30 requests per 30 s < 50 minimum
    h.fail(0.5);
    await h.engine.init();
    await h.tick(25);
    const fast = h.engine.status().slos[0]!.rules.find((r) => r.ruleId === 'fast-burn')!;
    expect(fast.dataState).toBe('insufficient_traffic');
    // The multi-window rule still has enough requests over 5 m and 1 h.
    expect(h.sent.filter((m) => m.type === 'firing')).toHaveLength(1);
  });

  it('raises a telemetry incident and holds SLO incidents when data goes stale', async () => {
    const h = harness();
    await h.engine.init();
    h.fail(0.1);
    await h.tick(4);
    expect(h.engine.status().slos[0]!.alert.status).toBe('FIRING');
    h.freshness.stalenessSeconds = 300;
    h.recover();
    await h.tick(6);
    const status = h.engine.status();
    expect(status.slos[0]!.alert.status).toBe('FIRING'); // not resolved by missing data
    expect(status.slos[0]!.windows[0]!.sli.state).toBe('stale');
    expect(status.telemetryAlert.status).toBe('FIRING');
    expect(h.sent.some((m) => m.alertKey === TELEMETRY_ALERT_KEY && m.type === 'firing')).toBe(
      true,
    );
  });

  it('keeps alert events in the outbox while Kafka is down', async () => {
    const h = harness();
    await h.engine.init();
    h.setPublishFailure(true);
    h.fail(0.1);
    await h.tick(4);
    expect(h.sent).toHaveLength(0);
    expect(h.engine.status().outbox).toBeGreaterThan(0);
    h.setPublishFailure(false);
    await h.tick();
    expect(h.sent.map((m) => m.type)).toContain('firing');
    expect(h.engine.status().outbox).toBe(0);
    expect(h.store.published.size).toBe(h.sent.length);
  });

  it('restores state after a restart without paging again', async () => {
    const store = new MemoryStore();
    const first = harness(store);
    await first.engine.init();
    first.fail(0.1);
    await first.tick(4);
    expect(first.sent.filter((m) => m.type === 'firing')).toHaveLength(1);

    const second = harness(store);
    second.fail(0.1);
    await second.engine.init();
    await second.tick(4);
    expect(second.sent.filter((m) => m.notify)).toHaveLength(0);
    expect(second.engine.status().slos[0]!.alert.incidentId).toBe(
      first.engine.status().slos[0]!.alert.incidentId,
    );
  });

  it('acknowledges an open incident through the engine', async () => {
    const h = harness();
    await h.engine.init();
    h.fail(0.1);
    await h.tick(4);
    const id = h.engine.status().slos[0]!.alert.incidentId!;
    const state = await h.engine.acknowledge(id, 'oncall');
    expect(state.status).toBe('ACKNOWLEDGED');
    expect(h.sent.at(-1)).toMatchObject({ type: 'acknowledged', notify: false });
    await expect(h.engine.acknowledge('inc-unknown', 'x')).rejects.toThrow('unknown incident');
  });
});
