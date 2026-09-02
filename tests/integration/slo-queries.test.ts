import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  insertSpans,
  sloDataSince,
  sloWindowCountsRaw,
  sloWindowCountsRollup,
  telemetryFreshness,
} from '@tracepulse/clickhouse-client';
import { millisToDateTime64 } from '@tracepulse/span-schema';
import type { SpanRecord } from '@tracepulse/span-schema';
import { computeSli } from '@tracepulse/slo-calculator';
import { startClickHouse } from '../support/clickhouse.js';
import type { ClickHouseHarness } from '../support/clickhouse.js';
import { makeSpan } from '../support/spans.js';

let ch: ClickHouseHarness;
// Align to a 10 s bucket so rollup windows cover exactly the same requests.
const now = new Date(Math.floor(Date.now() / 10_000) * 10_000);
const gateway = { service: 'api-gateway', route: '/api/checkout' };

beforeAll(async () => {
  ch = await startClickHouse('tracepulse_slo');
  const spans: SpanRecord[] = [];
  // Ten minutes of checkout traffic, 2 requests per second. Offsets of 1.25 s
  // keep every request off the window boundaries.
  for (let i = 0; i < 1200; i++) {
    const endMs = now.getTime() - 1250 - i * 500;
    const minute = Math.floor(i / 120);
    // Failures only in the most recent minute: 30 of its 120 requests.
    const bad = minute === 0 && i % 4 === 0;
    // Every tenth request is slow.
    const durationMs = i % 10 === 0 ? 450 : 40;
    spans.push(
      makeSpan({
        startMs: endMs - durationMs,
        durationMs,
        http_status_code: bad ? 503 : 201,
        status_code: bad ? 'ERROR' : 'UNSET',
      }),
    );
  }
  await insertSpans(ch.client, spans);
  // Duplicate delivery of the whole batch must not change any count.
  await insertSpans(
    ch.client,
    spans.map((s) => ({ ...s, ingested_at: millisToDateTime64(Date.now()) })),
  );
});

afterAll(async () => {
  await ch?.stop();
});

describe('SLO window queries', () => {
  const windows = [30_000, 60_000, 300_000, 600_000];

  it('counts eligible and bad requests per sliding window, once each', async () => {
    const raw = await sloWindowCountsRaw(ch.client, gateway, windows, now);
    expect(raw.map((w) => [w.windowMs, w.eligible, w.bad])).toEqual([
      [30_000, 58, 15],
      [60_000, 118, 30],
      [300_000, 598, 30],
      // The two oldest requests ended just over 10 minutes ago.
      [600_000, 1198, 30],
    ]);
    const sli = computeSli(raw[1]!, { objective: 0.999 });
    expect(sli.availability).toBeCloseTo(88 / 118, 12);
    expect(sli.burnRate).toBeCloseTo(30 / 118 / 0.001, 6);
  });

  it('gives the same answer from the 10-second rollup', async () => {
    const raw = await sloWindowCountsRaw(ch.client, gateway, windows, now);
    const rollup = await sloWindowCountsRollup(ch.client, gateway, windows, now);
    expect(rollup.map((w) => [w.eligible, w.bad])).toEqual(raw.map((w) => [w.eligible, w.bad]));
    expect(rollup.every((w) => w.source === 'rollup')).toBe(true);
  });

  it('counts latency SLO violations against the threshold', async () => {
    const raw = await sloWindowCountsRaw(
      ch.client,
      { ...gateway, latencyThresholdMs: 300 },
      [600_000],
      now,
    );
    const rollup = await sloWindowCountsRollup(
      ch.client,
      { ...gateway, latencyThresholdMs: 300 },
      [600_000],
      now,
    );
    expect(raw[0]).toMatchObject({ eligible: 1198, bad: 120 });
    expect(rollup[0]).toMatchObject({ eligible: 1198, bad: 120 });
    // Arbitrary thresholds are only available from raw facts.
    await expect(
      sloWindowCountsRollup(ch.client, { ...gateway, latencyThresholdMs: 250 }, [60_000], now),
    ).rejects.toThrow(RangeError);
  });

  it('returns zero counts, not errors, for services without traffic', async () => {
    const raw = await sloWindowCountsRaw(ch.client, { service: 'payment-service' }, [60_000], now);
    expect(raw[0]).toMatchObject({ eligible: 0, bad: 0 });
    expect(computeSli(raw[0]!, { objective: 0.999 }).state).toBe('no_data');
  });

  it('reports how much of the SLO period has data and how fresh telemetry is', async () => {
    const since = await sloDataSince(ch.client, gateway, 30 * 86_400_000, now);
    expect(now.getTime() - since!.getTime()).toBeGreaterThanOrEqual(600_000);
    expect(now.getTime() - since!.getTime()).toBeLessThan(620_000);
    expect(await sloDataSince(ch.client, { service: 'nobody' }, 86_400_000, now)).toBeNull();

    const fresh = await telemetryFreshness(ch.client, new Date());
    expect(fresh.stalenessSeconds).toBeLessThan(120);
    expect(fresh.recentSpans).toBeGreaterThan(0);
  });
});
