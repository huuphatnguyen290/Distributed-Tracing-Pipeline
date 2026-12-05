import {
  acknowledge,
  evaluate,
  evaluateFastRule,
  evaluateMultiWindowRule,
  initialState,
} from '@tracepulse/alert-rules';
import type { AlertState, IncidentEvent, RuleEvaluation } from '@tracepulse/alert-rules';
import { rollupSupports } from '@tracepulse/clickhouse-client';
import type { SloSelector, TelemetryFreshness, WindowCount } from '@tracepulse/clickhouse-client';
import { errorMessage } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import {
  STANDARD_WINDOWS,
  computeErrorBudget,
  computeSli,
  projectExhaustion,
} from '@tracepulse/slo-calculator';
import type {
  ErrorBudget,
  ExhaustionProjection,
  SliResult,
  SloDefinition,
  SloFile,
} from '@tracepulse/slo-calculator';
import { formatAlertText } from './messages.js';
import type { AlertMessage } from './messages.js';
import { engineMetrics as m } from './metrics.js';
import type { AlertPublisher } from './publisher.js';
import { chTimestamp } from './store.js';
import type { EngineStore, EvaluationRow, IncidentRow } from './store.js';

export interface SliQueries {
  raw(selector: SloSelector, windowsMs: number[], now: Date): Promise<WindowCount[]>;
  rollup(selector: SloSelector, windowsMs: number[], now: Date): Promise<WindowCount[]>;
  dataSince(selector: SloSelector, periodMs: number, now: Date): Promise<Date | null>;
  freshness(now: Date): Promise<TelemetryFreshness>;
}

export interface EngineOptions {
  rawWindowMaxMs: number;
  longWindowCacheMs: number;
  dashboardUrl: string;
}

export interface WindowStatus {
  label: string;
  windowMs: number;
  source: 'raw' | 'rollup';
  sli: SliResult;
}

export interface SloStatus {
  slo: SloDefinition;
  evaluatedAt: string;
  windows: WindowStatus[];
  budget: ErrorBudget & { projection: ExhaustionProjection; dataSince: string | null };
  rules: RuleEvaluation[];
  alert: Pick<AlertState, 'status' | 'severity' | 'incidentId' | 'conditionSince' | 'peakBurnRate'>;
}

export interface EngineStatus {
  evaluatedAt: string | null;
  freshness: TelemetryFreshness | null;
  slos: SloStatus[];
  telemetryAlert: AlertState;
  outbox: number;
  lastError: string | null;
}

export const TELEMETRY_ALERT_KEY = 'pipeline-telemetry';

const windowLabel = (ms: number) =>
  STANDARD_WINDOWS.find((w) => w.ms === ms)?.label ??
  (ms % 3_600_000 === 0
    ? `${ms / 3_600_000}h`
    : ms % 60_000 === 0
      ? `${ms / 60_000}m`
      : `${ms / 1000}s`);

/**
 * Evaluates every SLO on a fixed schedule: SLI windows from ClickHouse, burn
 * rate rules, then the incident state machines. Each cycle persists its
 * results before anything is published, and alert events go through an
 * outbox that survives Kafka outages and engine restarts.
 */
export class SloEngine {
  private readonly states = new Map<string, AlertState>();
  private readonly cache = new Map<
    string,
    { at: number; counts: WindowCount[]; since: Date | null }
  >();
  private outbox: AlertMessage[] = [];
  private lock: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private last: EngineStatus;

  constructor(
    private readonly config: SloFile,
    private readonly deps: {
      queries: SliQueries;
      store: EngineStore;
      publisher: AlertPublisher;
      logger: Logger;
      clock?: () => number;
    },
    private readonly options: EngineOptions,
  ) {
    this.last = {
      evaluatedAt: null,
      freshness: null,
      slos: [],
      telemetryAlert: initialState(TELEMETRY_ALERT_KEY),
      outbox: 0,
      lastError: null,
    };
  }

  private now(): number {
    return (this.deps.clock ?? Date.now)();
  }

  /** Restore persisted alert states and unpublished events. */
  async init(): Promise<void> {
    for (const state of await this.deps.store.loadStates()) this.states.set(state.alertKey, state);
    this.outbox = await this.deps.store.loadUnpublished();
    m.outboxSize.set(this.outbox.length);
    this.deps.logger.info(
      { restoredStates: this.states.size, unpublished: this.outbox.length },
      'engine state restored',
    );
  }

  start(): void {
    const interval = this.config.alerting.fastAlert.evaluationIntervalSeconds * 1000;
    let next = this.now();
    const loop = async () => {
      if (this.stopped) return;
      m.schedulingDelay.set(Math.max(0, this.now() - next) / 1000);
      try {
        await this.evaluateOnce();
      } catch (error) {
        // Logged and counted in evaluateOnce; the schedule continues.
        void error;
      }
      next += interval;
      // If a cycle overran, skip missed slots instead of running back to back.
      while (next < this.now()) next += interval;
      this.timer = setTimeout(() => void loop(), next - this.now());
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  status(): EngineStatus {
    return { ...this.last, outbox: this.outbox.length };
  }

  /** Serialize state changes: evaluations and acknowledgements never interleave. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  evaluateOnce(): Promise<EngineStatus> {
    return this.exclusive(() => this.cycle());
  }

  private async cycle(): Promise<EngineStatus> {
    const started = performance.now();
    const nowMs = this.now();
    const now = new Date(nowMs);
    try {
      const freshness = await this.deps.queries.freshness(now);
      m.freshness.set(freshness.stalenessSeconds ?? -1);
      const evaluations: EvaluationRow[] = [];
      const statuses: SloStatus[] = [];
      const published: Array<{ event: IncidentEvent; message: AlertMessage }> = [];

      for (const slo of this.config.slos) {
        const status = await this.evaluateSlo(slo, now, freshness, evaluations, published);
        statuses.push(status);
      }
      const telemetry = await this.evaluateTelemetry(freshness, nowMs, published);

      await this.deps.store.saveEvaluations(evaluations);
      if (published.length > 0) {
        await this.deps.store.saveEvents(published);
        this.outbox.push(...published.map((p) => p.message));
      }
      await this.flushOutbox();

      m.lastSuccess.set(nowMs / 1000);
      m.openIncidents.set(
        [...this.states.values()].filter(
          (s) => s.status === 'FIRING' || s.status === 'ACKNOWLEDGED',
        ).length,
      );
      this.last = {
        evaluatedAt: now.toISOString(),
        freshness,
        slos: statuses,
        telemetryAlert: telemetry,
        outbox: this.outbox.length,
        lastError: null,
      };
      return this.last;
    } catch (error) {
      m.evaluationErrors.inc();
      this.last = { ...this.last, lastError: errorMessage(error) };
      this.deps.logger.error({ err: error }, 'evaluation failed');
      throw error;
    } finally {
      m.evaluationDuration.observe((performance.now() - started) / 1000);
    }
  }

  private windowsFor(slo: SloDefinition): number[] {
    const alerting = this.config.alerting;
    const windows = new Set<number>(
      STANDARD_WINDOWS.map((w) => w.ms).filter((w) => w <= slo.period),
    );
    windows.add(slo.period);
    if (alerting.fastAlert.enabled) windows.add(alerting.fastAlert.shortWindowSeconds * 1000);
    for (const rule of alerting.alerts) {
      windows.add(rule.shortWindow);
      windows.add(rule.longWindow);
    }
    return [...windows].sort((a, b) => a - b);
  }

  private async counts(
    slo: SloDefinition,
    now: Date,
  ): Promise<{ counts: Map<number, WindowCount>; since: Date | null }> {
    const selector: SloSelector = {
      service: slo.service,
      ...(slo.route && { route: slo.route }),
      ...(slo.type === 'latency' && { latencyThresholdMs: slo.thresholdMs! }),
    };
    const windows = this.windowsFor(slo);
    const useRollup = rollupSupports(selector);
    const rawWindows = useRollup
      ? windows.filter((w) => w <= this.options.rawWindowMaxMs)
      : windows;
    const longWindows = useRollup ? windows.filter((w) => w > this.options.rawWindowMaxMs) : [];

    const timed = async <T>(source: string, fn: () => Promise<T>) => {
      const t = performance.now();
      try {
        return await fn();
      } finally {
        m.queryDuration.observe({ source }, (performance.now() - t) / 1000);
      }
    };

    const raw = await timed('raw', () => this.deps.queries.raw(selector, rawWindows, now));
    let cached = this.cache.get(slo.name);
    if (!cached || now.getTime() - cached.at >= this.options.longWindowCacheMs) {
      const [rolled, since] = await Promise.all([
        timed('rollup', () => this.deps.queries.rollup(selector, longWindows, now)),
        timed('rollup', () => this.deps.queries.dataSince(selector, slo.period, now)),
      ]);
      cached = { at: now.getTime(), counts: rolled, since };
      this.cache.set(slo.name, cached);
    }
    return {
      counts: new Map([...raw, ...cached.counts].map((c) => [c.windowMs, c])),
      since: cached.since,
    };
  }

  private async evaluateSlo(
    slo: SloDefinition,
    now: Date,
    freshness: TelemetryFreshness,
    evaluations: EvaluationRow[],
    published: Array<{ event: IncidentEvent; message: AlertMessage }>,
  ): Promise<SloStatus> {
    const alerting = this.config.alerting;
    const queryStarted = performance.now();
    const { counts, since } = await this.counts(slo, now);
    const queryMs = performance.now() - queryStarted;

    const sliFor = (windowMs: number): SliResult => {
      const c = counts.get(windowMs) ?? { eligible: 0, bad: 0 };
      return computeSli(c, {
        objective: slo.objective,
        stalenessSeconds: freshness.stalenessSeconds,
        maxStalenessSeconds: alerting.maxTelemetryStalenessSeconds,
      });
    };

    const windows: WindowStatus[] = [...counts.values()]
      .sort((a, b) => a.windowMs - b.windowMs)
      .map((c) => ({
        label: windowLabel(c.windowMs),
        windowMs: c.windowMs,
        source: c.source,
        sli: sliFor(c.windowMs),
      }));
    for (const w of windows) {
      evaluations.push({
        evaluated_at: chTimestamp(now.getTime()),
        slo_name: slo.name,
        window_seconds: Math.round(w.windowMs / 1000),
        source: w.source,
        state: w.sli.state,
        eligible: w.sli.eligible,
        bad: w.sli.bad,
        availability: w.sli.availability,
        burn_rate: w.sli.burnRate,
        staleness_seconds: freshness.stalenessSeconds,
        query_ms: queryMs,
      });
      if (w.sli.burnRate === null) m.burnRate.remove({ slo: slo.name, window: w.label });
      else m.burnRate.set({ slo: slo.name, window: w.label }, w.sli.burnRate);
      if (w.sli.availability !== null)
        m.availability.set({ slo: slo.name, window: w.label }, w.sli.availability);
    }

    const rules: RuleEvaluation[] = [];
    if (alerting.fastAlert.enabled) {
      rules.push(
        evaluateFastRule(sliFor(alerting.fastAlert.shortWindowSeconds * 1000), alerting.fastAlert),
      );
    }
    for (const rule of alerting.alerts) {
      rules.push(evaluateMultiWindowRule(sliFor(rule.shortWindow), sliFor(rule.longWindow), rule));
    }

    const result = evaluate(this.stateFor(slo.name), rules, now.getTime(), {
      resolveAfterEvaluations: alerting.resolveAfterEvaluations,
      cooldownMs: alerting.cooldownSeconds * 1000,
    });
    await this.commitState(result.state, result.events, published, (event) => {
      const window = event.rules[0]?.shortWindowMs ?? alerting.fastAlert.shortWindowSeconds * 1000;
      const sli = sliFor(window);
      return {
        kind: 'slo',
        sloName: slo.name,
        service: slo.service,
        objective: slo.objective,
        observed: {
          windowSeconds: window / 1000,
          eligible: sli.eligible,
          availability: sli.availability,
          errorRate: sli.observedErrorRate,
          burnRate: sli.burnRate,
        },
      };
    });

    const periodCounts = counts.get(slo.period) ?? { eligible: 0, bad: 0 };
    const coveredMs = since ? now.getTime() - since.getTime() : 0;
    const budget = computeErrorBudget(periodCounts, slo.objective, slo.period, coveredMs);
    if (budget.remaining !== null) m.budgetRemaining.set({ slo: slo.name }, budget.remaining);
    const hourBurn = sliFor(3_600_000).burnRate;

    return {
      slo,
      evaluatedAt: now.toISOString(),
      windows,
      budget: {
        ...budget,
        projection: projectExhaustion(budget.remaining, hourBurn, slo.period),
        dataSince: since?.toISOString() ?? null,
      },
      rules,
      alert: {
        status: result.state.status,
        severity: result.state.severity,
        incidentId: result.state.incidentId,
        conditionSince: result.state.conditionSince,
        peakBurnRate: result.state.peakBurnRate,
      },
    };
  }

  /**
   * Missing telemetry is its own incident: it means the SLOs above cannot be
   * trusted, which must never look like "all healthy".
   */
  private async evaluateTelemetry(
    freshness: TelemetryFreshness,
    nowMs: number,
    published: Array<{ event: IncidentEvent; message: AlertMessage }>,
  ): Promise<AlertState> {
    const alerting = this.config.alerting;
    const stale =
      freshness.stalenessSeconds === null ||
      freshness.stalenessSeconds > alerting.maxTelemetryStalenessSeconds;
    const rule: RuleEvaluation = {
      ruleId: 'telemetry-stale',
      severity: 'high',
      satisfied: stale,
      requiredConsecutive: 2,
      dataState: 'ok',
      shortWindowMs: alerting.maxTelemetryStalenessSeconds * 1000,
      longWindowMs: null,
      shortBurnRate: null,
      longBurnRate: null,
      shortEligible: freshness.recentSpans,
      burnRateThreshold: 0,
    };
    const result = evaluate(this.stateFor(TELEMETRY_ALERT_KEY), [rule], nowMs, {
      resolveAfterEvaluations: 2,
      cooldownMs: alerting.cooldownSeconds * 1000,
    });
    await this.commitState(result.state, result.events, published, () => ({
      kind: 'telemetry',
      sloName: null,
      service: null,
      objective: null,
      observed: null,
    }));
    return result.state;
  }

  private stateFor(key: string): AlertState {
    return this.states.get(key) ?? initialState(key);
  }

  private async commitState(
    state: AlertState,
    events: IncidentEvent[],
    published: Array<{ event: IncidentEvent; message: AlertMessage }>,
    describe: (
      event: IncidentEvent,
    ) => Pick<AlertMessage, 'kind' | 'sloName' | 'service' | 'objective' | 'observed'>,
  ): Promise<void> {
    const previous = this.states.get(state.alertKey);
    this.states.set(state.alertKey, state);
    if (events.length === 0 && previous && JSON.stringify(previous) === JSON.stringify(state))
      return;
    for (const event of events) {
      m.incidentEvents.inc({ type: event.type, severity: event.severity ?? 'none' });
      const message = this.toMessage(event, describe(event));
      published.push({ event, message });
      if (event.incidentId) await this.deps.store.saveIncident(this.incidentRow(state, message));
    }
    await this.deps.store.saveState(state);
  }

  private toMessage(
    event: IncidentEvent,
    details: Pick<AlertMessage, 'kind' | 'sloName' | 'service' | 'objective' | 'observed'>,
  ): AlertMessage {
    const base = {
      schema: 'tracepulse.alert.v1' as const,
      eventId: event.eventId,
      type: event.type,
      notify: event.notify,
      incidentId: event.incidentId,
      alertKey: event.alertKey,
      severity: event.severity,
      status: event.status,
      conditionSince: event.conditionSince ? new Date(event.conditionSince).toISOString() : null,
      at: new Date(event.at).toISOString(),
      peakBurnRate: event.peakBurnRate,
      url: `${this.options.dashboardUrl}/incidents/${event.incidentId ?? ''}`,
      ...details,
    };
    return { ...base, ...formatAlertText(base) };
  }

  private incidentRow(state: AlertState, message: AlertMessage): IncidentRow {
    const ts = (v: number | null) => (v === null ? null : chTimestamp(v));
    return {
      incident_id: state.incidentId!,
      alert_key: state.alertKey,
      slo_name: message.sloName ?? '',
      service_name: message.service ?? '',
      kind: message.kind,
      severity: state.severity ?? '',
      status: state.status,
      condition_started_at: chTimestamp(state.conditionSince ?? state.firedAt ?? this.now()),
      created_at: chTimestamp(state.firedAt ?? this.now()),
      acknowledged_at: ts(state.acknowledgedAt),
      acknowledged_by: state.acknowledgedBy ?? '',
      resolved_at: ts(state.resolvedAt),
      peak_burn_rate: state.peakBurnRate ?? 0,
      summary: message.title,
      updated_at: chTimestamp(this.now()),
    };
  }

  /** Publish everything waiting; on failure keep it for the next cycle (Kafka is the delivery outbox). */
  private async flushOutbox(): Promise<void> {
    if (this.outbox.length === 0) return;
    const batch = [...this.outbox];
    try {
      await this.deps.publisher.publish(batch);
      this.outbox = this.outbox.slice(batch.length);
      await this.deps.store.markPublished(batch).catch((error: unknown) => {
        // Already in Kafka; at worst it is re-published after a restart and deduplicated downstream.
        this.deps.logger.warn({ err: error }, 'could not mark events as published');
      });
    } catch (error) {
      m.publishFailures.inc();
      this.deps.logger.warn(
        { err: error, pending: this.outbox.length },
        'alert publish failed; will retry',
      );
    } finally {
      m.outboxSize.set(this.outbox.length);
    }
  }

  /** Acknowledge an open incident by ID. */
  acknowledge(incidentId: string, by: string): Promise<AlertState> {
    return this.exclusive(async () => {
      const state = [...this.states.values()].find((s) => s.incidentId === incidentId);
      if (!state) throw new Error('unknown incident');
      const result = acknowledge(state, incidentId, by, this.now());
      const slo = this.config.slos.find((s) => s.name === state.alertKey);
      const published: Array<{ event: IncidentEvent; message: AlertMessage }> = [];
      await this.commitState(result.state, result.events, published, () => ({
        kind: slo ? 'slo' : 'telemetry',
        sloName: slo?.name ?? null,
        service: slo?.service ?? null,
        objective: slo?.objective ?? null,
        observed: null,
      }));
      if (published.length > 0) {
        await this.deps.store.saveEvents(published);
        this.outbox.push(...published.map((p) => p.message));
        await this.flushOutbox();
      }
      return result.state;
    });
  }
}
