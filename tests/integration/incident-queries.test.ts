import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  burnRateHistory,
  getIncident,
  incidentDeliveries,
  incidentEvents,
  listIncidents,
} from '@tracepulse/clickhouse-client';
import { startClickHouse } from '../support/clickhouse.js';
import type { ClickHouseHarness } from '../support/clickhouse.js';

let ch: ClickHouseHarness;
const now = Date.now();
const ts = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
const range = { from: new Date(now - 3_600_000), to: new Date(now + 60_000) };

function incident(
  id: string,
  status: string,
  updatedMs: number,
  extra: Record<string, unknown> = {},
) {
  return {
    incident_id: id,
    alert_key: 'slo:checkout-availability',
    slo_name: 'checkout-availability',
    service_name: 'api-gateway',
    kind: 'slo_burn',
    severity: 'critical',
    status,
    condition_started_at: ts(now - 600_000),
    created_at: ts(now - 590_000),
    acknowledged_at: null,
    acknowledged_by: '',
    resolved_at: null,
    peak_burn_rate: 20,
    summary: 'checkout failing',
    updated_at: ts(updatedMs),
    ...extra,
  };
}

beforeAll(async () => {
  ch = await startClickHouse('tracepulse_incidents');
  await ch.client.insert({
    table: 'incidents',
    format: 'JSONEachRow',
    values: [
      incident('inc-a', 'FIRING', now - 500_000),
      incident('inc-a', 'RESOLVED', now - 100_000, {
        resolved_at: ts(now - 100_000),
        peak_burn_rate: 31,
      }),
      incident('inc-b', 'FIRING', now - 50_000, {
        created_at: ts(now - 60_000),
        slo_name: 'payment-availability',
        service_name: 'payment-service',
      }),
    ],
  });
  const event = (
    id: string,
    type: string,
    atMs: number,
    published: string | null,
    version: number,
  ) => ({
    event_id: id,
    incident_id: 'inc-a',
    alert_key: 'slo:checkout-availability',
    type,
    severity: 'critical',
    notify: 1,
    at: ts(atMs),
    payload: JSON.stringify({ eventId: id, type }),
    published_at: published,
    version: ts(version),
  });
  await ch.client.insert({
    table: 'incident_events',
    format: 'JSONEachRow',
    values: [
      event('inc-a:FIRING:1', 'FIRING', now - 590_000, null, now - 590_000),
      // Published later: a second version of the same event.
      event('inc-a:FIRING:1', 'FIRING', now - 590_000, ts(now - 589_000), now - 589_000),
      event('inc-a:RESOLVED:1', 'RESOLVED', now - 100_000, null, now - 100_000),
    ],
  });
  await ch.client.insert({
    table: 'notification_deliveries',
    format: 'JSONEachRow',
    values: [
      {
        event_id: 'inc-a:FIRING:1',
        incident_id: 'inc-a',
        channel: 'webhook',
        attempt: 1,
        outcome: 'failed',
        error: 'HTTP 503',
        attempted_at: ts(now - 588_000),
        latency_ms: 12,
      },
      {
        event_id: 'inc-a:FIRING:1',
        incident_id: 'inc-a',
        channel: 'webhook',
        attempt: 2,
        outcome: 'delivered',
        error: '',
        attempted_at: ts(now - 587_000),
        latency_ms: 9,
      },
    ],
  });
  await ch.client.insert({
    table: 'slo_evaluations',
    format: 'JSONEachRow',
    values: [0, 5_000, 65_000].map((offset, i) => ({
      evaluated_at: ts(now - 120_000 + offset),
      slo_name: 'checkout-availability',
      window_seconds: 300,
      source: 'raw',
      state: 'ok',
      eligible: 100 + i,
      bad: i,
      availability: 1 - i / 100,
      burn_rate: i * 10,
      staleness_seconds: 1,
      query_ms: 3,
    })),
  });
});

afterAll(async () => {
  await ch?.stop();
});

describe('incident queries', () => {
  it('returns the newest version of each incident', async () => {
    const all = await listIncidents(ch.client, { range });
    // Newest first.
    expect(all.map((i) => [i.incidentId, i.status])).toEqual([
      ['inc-b', 'FIRING'],
      ['inc-a', 'RESOLVED'],
    ]);
    const a = await getIncident(ch.client, 'inc-a');
    expect(a).toMatchObject({ status: 'RESOLVED', peakBurnRate: 31, acknowledgedBy: null });
    expect(a?.resolvedAt).toBe(new Date(now - 100_000).toISOString());
  });

  it('filters on status after collapsing versions', async () => {
    const open = await listIncidents(ch.client, { range, status: 'open' });
    expect(open.map((i) => i.incidentId)).toEqual(['inc-b']);
    const payment = await listIncidents(ch.client, { range, service: 'payment-service' });
    expect(payment.map((i) => i.incidentId)).toEqual(['inc-b']);
  });

  it('returns each event once, in order, with its publication time', async () => {
    const events = await incidentEvents(ch.client, 'inc-a');
    expect(events.map((e) => e.eventId)).toEqual(['inc-a:FIRING:1', 'inc-a:RESOLVED:1']);
    expect(events[0]?.publishedAt).toBe(new Date(now - 589_000).toISOString());
    expect(events[1]?.publishedAt).toBeNull();
  });

  it('lists delivery attempts', async () => {
    const deliveries = await incidentDeliveries(ch.client, 'inc-a');
    expect(deliveries.map((d) => [d.attempt, d.outcome, d.error])).toEqual([
      [1, 'failed', 'HTTP 503'],
      [2, 'delivered', null],
    ]);
  });

  it('buckets burn-rate history keeping the last evaluation per bucket', async () => {
    const points = await burnRateHistory(ch.client, 'checkout-availability', range, 60);
    expect(points.length).toBeGreaterThanOrEqual(2);
    expect(points.at(-1)?.burnRate).toBe(20);
    expect(points.every((p) => p.windowSeconds === 300)).toBe(true);
  });
});
