import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { QueryRangeError } from '@tracepulse/clickhouse-client';
import { createLogger } from '@tracepulse/shared';
import type { Analytics } from '../src/analytics.js';
import { buildApp } from '../src/app.js';
import { HttpError } from '../src/openapi.js';
import { PipelineSampler } from '../src/pipeline-sampler.js';
import type { ApiDeps } from '../src/routes/deps.js';
import { TrafficGenerator } from '../src/traffic.js';
import type { Upstream } from '../src/upstream.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const TRACE = 'a'.repeat(32);

function span(
  id: string,
  parent: string,
  service: string,
  kind: string,
  startMs: number,
  endMs: number,
) {
  const t = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '000000');
  return {
    trace_id: TRACE,
    span_id: id,
    parent_span_id: parent,
    service_name: service,
    span_name: `${service} op`,
    span_kind: kind,
    start_time: t(startMs),
    end_time: t(endMs),
    duration_ns: String((endMs - startMs) * 1e6),
    status_code: 'UNSET',
    status_message: '',
    http_method: 'POST',
    http_route: '/api/checkout',
    http_status_code: 201,
    error_type: '',
    peer_service: '',
    attributes: {},
    event_times: [],
    event_names: [],
    event_attributes: [],
    ingested_at: t(endMs + 1000),
  };
}

function setup(options: { demo?: boolean; apiToken?: string; benchmarksDir?: string } = {}) {
  const analytics = {
    searchTraces: vi.fn(async () => ({ traces: [], total: 0 })),
    traceSpans: vi.fn(async (id: string) =>
      id === TRACE
        ? [
            span('1'.repeat(16), '', 'api-gateway', 'SERVER', 0, 100),
            span('2'.repeat(16), '1'.repeat(16), 'api-gateway', 'CLIENT', 10, 90),
            span('3'.repeat(16), '2'.repeat(16), 'order-service', 'SERVER', 15, 85),
          ]
        : [],
    ),
    redMetrics: vi.fn(async () => []),
    redTotals: vi.fn(async () => ({ service: 'all', requests: 0 })),
    redSeries: vi.fn(async () => ({ stepSeconds: 10, points: [] })),
    services: vi.fn(async () => [{ service: 'api-gateway', requests: 5 }]),
    dependencies: vi.fn(async () => ({ nodes: [], edges: [] })),
    incidents: vi.fn(async () => []),
    incident: vi.fn(async (id: string) =>
      id === 'inc-1'
        ? {
            incidentId: 'inc-1',
            kind: 'slo',
            service: 'payment-service',
            conditionStartedAt: new Date(Date.now() - 300_000).toISOString(),
            resolvedAt: null,
          }
        : null,
    ),
    incidentEvents: vi.fn(async () => [{ eventId: 'e1' }]),
    incidentDeliveries: vi.fn(async () => []),
    burnRate: vi.fn(async () => [
      {
        time: 't1',
        windowSeconds: 300,
        burnRate: 2,
        availability: 0.99,
        eligible: 10,
        state: 'ok',
      },
      {
        time: 't1',
        windowSeconds: 3600,
        burnRate: 1,
        availability: 0.995,
        eligible: 99,
        state: 'ok',
      },
    ]),
    freshness: vi.fn(async () => ({
      newestIngestedAt: null,
      stalenessSeconds: null,
      recentSpans: 0,
    })),
    storedSpans: vi.fn(async () => ({ unique: 900, rows: 912 })),
    ping: vi.fn(async () => true),
  } as unknown as Analytics & Record<string, ReturnType<typeof vi.fn>>;

  const upstream: Upstream = {
    engineStatus: vi.fn(async () => {
      throw new HttpError(502, 'slo-engine:4200 is unreachable');
    }),
    acknowledge: vi.fn(async (id: string, by: string) => ({
      incidentId: id,
      status: 'ACKNOWLEDGED',
      by,
    })),
    consumerStatus: vi.fn(async () => []),
    listFaults: vi.fn(async () => ({ faults: [{ id: 'f1', kind: 'error' }] })),
    addFault: vi.fn(async () => ({ id: 'f2' })),
    removeFault: vi.fn(async () => undefined),
    clearFaults: vi.fn(async () => undefined),
    services: () => ['api-gateway', 'order-service'],
  };
  const deps: ApiDeps = {
    analytics,
    upstream,
    sampler: new PipelineSampler([], 5000, logger),
    traffic: new TrafficGenerator(async () => 201),
    benchmarksDir: options.benchmarksDir ?? join(tmpdir(), 'tracepulse-no-such-dir'),
    logger,
  };
  const app = buildApp(deps, {
    demoControlsEnabled: options.demo ?? false,
    ...(options.apiToken && { apiToken: options.apiToken }),
  });
  return { app, analytics, upstream, deps };
}

describe('observability API', () => {
  it('counts gateway requests even when callers provide a trace parent', async () => {
    const { app, analytics } = setup();
    const response = await app.inject('/api/overview');
    expect(response.statusCode).toBe(200);
    for (const query of [analytics.redTotals, analytics.redSeries]) {
      const filter = query.mock.calls[0]?.[0];
      expect(filter).toMatchObject({ service: 'api-gateway' });
      expect(filter).not.toMatchObject({ rootOnly: true });
    }
  });

  it('validates query parameters before touching ClickHouse', async () => {
    const { app, analytics } = setup();
    const response = await app.inject('/api/traces?limit=5000&status=broken');
    expect(response.statusCode).toBe(400);
    expect(
      response
        .json()
        .details.map((d: { path: string }) => d.path)
        .sort(),
    ).toEqual(['limit', 'status']);
    expect(analytics.searchTraces).not.toHaveBeenCalled();
  });

  it('resolves relative ranges and passes filters through', async () => {
    const { app, analytics } = setup();
    const before = Date.now();
    const response = await app.inject(
      '/api/traces?range=1h&service=order-service&minDurationMs=200',
    );
    expect(response.statusCode).toBe(200);
    const call = analytics.searchTraces.mock.calls[0]![0] as {
      range: { from: Date; to: Date };
      service: string;
      minDurationMs: number;
      sort: string;
    };
    expect(call).toMatchObject({
      service: 'order-service',
      minDurationMs: 200,
      sort: 'start_time',
    });
    expect(call.range.to.getTime() - call.range.from.getTime()).toBe(3_600_000);
    expect(call.range.to.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('maps range errors to 400 and ClickHouse limits to 504', async () => {
    const { app, analytics } = setup();
    analytics.dependencies.mockRejectedValueOnce(new QueryRangeError('range longer than 31 days'));
    expect((await app.inject('/api/dependencies')).statusCode).toBe(400);
    analytics.dependencies.mockRejectedValueOnce(
      Object.assign(new Error('Timeout exceeded'), { code: '159' }),
    );
    const timeout = await app.inject('/api/dependencies');
    expect(timeout.statusCode).toBe(504);
    analytics.dependencies.mockRejectedValueOnce(new Error('secret internals'));
    const failure = await app.inject('/api/dependencies');
    expect(failure.statusCode).toBe(500);
    expect(failure.body).not.toContain('secret');
  });

  it('reconstructs a trace and 404s an unknown one', async () => {
    const { app } = setup();
    const trace = await app.inject(`/api/traces/${TRACE.toUpperCase()}`);
    expect(trace.statusCode).toBe(200);
    expect(trace.json()).toMatchObject({ traceId: TRACE, spanCount: 3 });
    expect((await app.inject(`/api/traces/${'b'.repeat(32)}`)).statusCode).toBe(404);
    expect((await app.inject('/api/traces/not-a-trace-id')).statusCode).toBe(400);
  });

  it('returns incident evidence: events, deliveries and failing traces from the window', async () => {
    const { app, analytics } = setup();
    const response = await app.inject('/api/incidents/inc-1');
    expect(response.statusCode).toBe(200);
    expect(response.json().events).toEqual([{ eventId: 'e1' }]);
    expect(analytics.searchTraces).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'payment-service', status: 'error', limit: 20 }),
    );
    expect((await app.inject('/api/incidents/nope')).statusCode).toBe(404);
  });

  it('groups burn-rate history by window', async () => {
    const { app } = setup();
    const response = await app.inject('/api/slos/checkout-availability/burn-rate?range=1h');
    expect(response.json().windows.map((w: { windowSeconds: number }) => w.windowSeconds)).toEqual([
      300, 3600,
    ]);
  });

  it('keeps the overview usable when the SLO engine is down', async () => {
    const { app } = setup();
    const response = await app.inject('/api/overview');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.services).toEqual([{ service: 'api-gateway', requests: 5 }]);
    expect(body.slos).toBeNull();
    expect(body.errors).toEqual({ engine: 'slo-engine:4200 is unreachable' });
  });

  it('forwards acknowledgements to the engine', async () => {
    const { app, upstream } = setup();
    const response = await app.inject({
      method: 'POST',
      url: '/api/incidents/inc-1/acknowledge',
      payload: { by: 'alice' },
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.acknowledge).toHaveBeenCalledWith('inc-1', 'alice');
  });

  it('refuses demo controls unless enabled', async () => {
    const { app, upstream } = setup({ demo: false });
    const response = await app.inject({
      method: 'POST',
      url: '/api/demo/faults',
      payload: { service: 'payment-service', kind: 'error', probability: 0.5 },
    });
    expect(response.statusCode).toBe(403);
    expect(upstream.addFault).not.toHaveBeenCalled();
  });

  it('injects faults with a default expiry and scopes fault IDs by service', async () => {
    const { app, upstream } = setup({ demo: true });
    const created = await app.inject({
      method: 'POST',
      url: '/api/demo/faults',
      payload: { service: 'payment-service', kind: 'error', probability: 0.5 },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().id).toBe('payment-service:f2');
    expect(upstream.addFault).toHaveBeenCalledWith('payment-service', {
      kind: 'error',
      probability: 0.5,
      durationSeconds: 300,
    });
    const listed = await app.inject('/api/demo/faults');
    expect(listed.json().faults.map((f: { id: string }) => f.id)).toEqual([
      'api-gateway:f1',
      'order-service:f1',
    ]);
    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/demo/faults/payment-service:f2',
    });
    expect(removed.statusCode).toBe(204);
    expect(upstream.removeFault).toHaveBeenCalledWith('payment-service', 'f2');
  });

  it('caps demo traffic', async () => {
    const { app, deps } = setup({ demo: true });
    const tooMuch = await app.inject({
      method: 'POST',
      url: '/api/demo/traffic',
      payload: { rps: 5000 },
    });
    expect(tooMuch.statusCode).toBe(400);
    const started = await app.inject({
      method: 'POST',
      url: '/api/demo/traffic',
      payload: { rps: 2, durationSeconds: 5 },
    });
    expect(started.statusCode).toBe(202);
    const again = await app.inject({ method: 'POST', url: '/api/demo/traffic', payload: {} });
    expect(again.statusCode).toBe(409);
    deps.traffic.stop();
  });

  it('requires the API token when one is configured', async () => {
    const { app } = setup({ apiToken: 'a-long-enough-api-token' });
    expect((await app.inject('/api/services')).statusCode).toBe(401);
    const ok = await app.inject({
      url: '/api/services',
      headers: { authorization: 'Bearer a-long-enough-api-token' },
    });
    expect(ok.statusCode).toBe(200);
    // Health stays open for orchestrators.
    expect((await app.inject('/health')).statusCode).toBe(200);
  });

  it('serves recorded benchmark results and rejects path tricks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tp-bench-'));
    await writeFile(
      join(dir, 'ingest-throughput.json'),
      JSON.stringify({
        benchmark: 'A',
        title: 'Ingest',
        startedAt: '2026-01-01T00:00:00Z',
        summary: { spansPerSecond: 1 },
      }),
    );
    const { app } = setup({ benchmarksDir: dir });
    const list = await app.inject('/api/benchmarks');
    expect(list.json().results).toMatchObject([
      { name: 'ingest-throughput', benchmark: 'A', valid: true },
    ]);
    expect((await app.inject('/api/benchmarks/ingest-throughput')).json().title).toBe('Ingest');
    expect((await app.inject('/api/benchmarks/..%2F..%2Fpackage')).statusCode).toBe(400);
  });

  it('documents every route in the OpenAPI document', async () => {
    const { app } = setup();
    const doc = (await app.inject('/openapi.json')).json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        '/api/traces',
        '/api/traces/{traceId}',
        '/api/slos/{name}/burn-rate',
        '/api/demo/faults',
      ]),
    );
    const params = doc.paths['/api/traces'].get.parameters.map((p: { name: string }) => p.name);
    expect(params).toEqual(expect.arrayContaining(['from', 'to', 'range', 'service', 'limit']));
  });
});

describe('pipeline status', () => {
  it('reports stored spans and leaves unsampled rates empty', async () => {
    const { app } = setup();
    const body = (await app.inject('/api/pipeline/status')).json();
    expect(body.stored).toEqual({
      windowSeconds: 900,
      uniqueSpans: 900,
      rows: 912,
      duplicateRows: 12,
    });
    // No metric samples yet: unknown, not zero.
    expect(body.consumer.persistedPerSecond).toBeNull();
    expect(body.totals.insertRetries).toBeNull();
  });
});
