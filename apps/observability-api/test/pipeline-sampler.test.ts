import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@tracepulse/shared';
import { parsePrometheus, sum } from '../src/prometheus.js';
import { PipelineSampler } from '../src/pipeline-sampler.js';

const logger = createLogger({ service: 'test', level: 'silent' });

describe('parsePrometheus', () => {
  it('reads names, labels (with escapes) and values, skipping comments', () => {
    const samples = parsePrometheus(
      [
        '# HELP consumer_spans_persisted_total Spans persisted',
        '# TYPE consumer_spans_persisted_total counter',
        'consumer_spans_persisted_total 42',
        'consumer_insert_batches_total{outcome="success"} 7',
        'consumer_insert_batches_total{outcome="failure",note="a \\"quoted\\" value"} 2',
        'otelcol_exporter_queue_size{exporter="kafka"} 3 1700000000000',
        'broken line',
      ].join('\n'),
    );
    expect(samples).toHaveLength(4);
    expect(samples[2]?.labels).toEqual({ outcome: 'failure', note: 'a "quoted" value' });
    expect(sum(samples, 'consumer_insert_batches_total')).toBe(9);
    expect(sum(samples, 'consumer_insert_batches_total', { outcome: 'failure' })).toBe(2);
    expect(sum(samples, 'missing_metric')).toBeNull();
  });
});

describe('PipelineSampler', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Serve a sequence of /metrics bodies, one per scrape. */
  function serve(bodies: string[]) {
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body = bodies[Math.min(call++, bodies.length - 1)]!;
      return new Response(body, { status: 200 });
    });
  }

  it('derives per-second rates from counter deltas and survives restarts', async () => {
    const now = vi.spyOn(Date, 'now');
    serve([
      'consumer_spans_persisted_total 100',
      'consumer_spans_persisted_total 400',
      // Process restarted: the counter starts over.
      'consumer_spans_persisted_total 50',
    ]);
    const sampler = new PipelineSampler(
      [{ component: 'consumer', url: 'http://c/metrics' }],
      5000,
      logger,
    );
    now.mockReturnValue(0);
    await sampler.sample();
    expect(sampler.rate('consumer.persisted')).toBeNull();
    now.mockReturnValue(10_000);
    await sampler.sample();
    expect(sampler.rate('consumer.persisted', 10_000)).toBe(30);
    now.mockReturnValue(20_000);
    await sampler.sample();
    // 50 new spans over the last 10 s, not a negative rate.
    expect(sampler.rate('consumer.persisted', 10_000)).toBe(5);
    expect(sampler.latest()?.up).toEqual({ consumer: true });
  });

  it('marks a component down when its scrape fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connection refused'));
    const sampler = new PipelineSampler(
      [{ component: 'collector', url: 'http://x/metrics' }],
      5000,
      logger,
    );
    const snapshot = await sampler.sample();
    expect(snapshot.up).toEqual({ collector: false });
    expect(snapshot.values['collector.accepted']).toBeNull();
  });

  it('estimates ingest latency quantiles from histogram bucket deltas', async () => {
    const now = vi.spyOn(Date, 'now');
    const histogram = (counts: [string, number][]) =>
      counts
        .map(([le, n]) => `consumer_span_ingest_latency_seconds_bucket{le="${le}"} ${n}`)
        .join('\n');
    serve([
      histogram([
        ['0.5', 0],
        ['1', 0],
        ['+Inf', 0],
      ]),
      histogram([
        ['0.5', 90],
        ['1', 100],
        ['+Inf', 100],
      ]),
    ]);
    const sampler = new PipelineSampler(
      [{ component: 'consumer', url: 'http://c/metrics' }],
      5000,
      logger,
    );
    now.mockReturnValue(0);
    await sampler.sample();
    now.mockReturnValue(60_000);
    await sampler.sample();
    // Median falls in the first bucket: interpolated to 0.5 * 50/90.
    expect(sampler.latencyQuantile(0.5)).toBeCloseTo(0.2778, 3);
    // p95 falls in (0.5, 1]: 0.5 + 0.5 * (95 - 90) / 10.
    expect(sampler.latencyQuantile(0.95)).toBeCloseTo(0.75, 5);
  });
});
