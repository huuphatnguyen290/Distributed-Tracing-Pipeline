import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildReceiver } from '../src/app.js';

const alert = {
  eventId: 'inc-1:firing:1',
  incidentId: 'inc-1',
  type: 'firing',
  severity: 'critical',
  title: 'CRITICAL',
  at: '2026-12-04T10:00:00.000Z',
};

describe('webhook receiver', () => {
  it('stamps receipt time and keeps deliveries idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'receipts-'));
    const file = join(dir, 'receipts.jsonl');
    const app = buildReceiver({
      receiptsFile: file,
      clock: () => Date.parse('2026-12-04T10:00:03.250Z'),
    });
    const first = await app.inject({ method: 'POST', url: '/webhooks/alerts', payload: alert });
    expect(first.statusCode).toBe(202);
    const again = await app.inject({ method: 'POST', url: '/webhooks/alerts', payload: alert });
    expect(again.json()).toMatchObject({ status: 'duplicate' });

    const list = (await app.inject({ url: '/receipts' })).json() as {
      receipts: Array<Record<string, unknown>>;
    };
    expect(list.receipts).toEqual([
      expect.objectContaining({
        eventId: 'inc-1:firing:1',
        receivedAt: '2026-12-04T10:00:03.250Z',
        deliveries: 2,
      }),
    ]);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('filters receipts and rejects malformed payloads', async () => {
    const app = buildReceiver();
    await app.inject({ method: 'POST', url: '/webhooks/alerts', payload: alert });
    await app.inject({
      method: 'POST',
      url: '/webhooks/alerts',
      payload: { ...alert, eventId: 'inc-2:firing:1', incidentId: 'inc-2' },
    });
    const filtered = (await app.inject({ url: '/receipts?incidentId=inc-2' })).json() as {
      receipts: unknown[];
    };
    expect(filtered.receipts).toHaveLength(1);
    expect(
      (await app.inject({ method: 'POST', url: '/webhooks/alerts', payload: { type: 'x' } }))
        .statusCode,
    ).toBe(400);
    expect((await app.inject({ url: '/receipts?limit=0' })).statusCode).toBe(400);
    await app.inject({ method: 'DELETE', url: '/receipts' });
    expect(
      ((await app.inject({ url: '/receipts' })).json() as { receipts: unknown[] }).receipts,
    ).toHaveLength(0);
  });
});

describe('webhook receiver persistence', () => {
  it('does not record a receipt it failed to persist', async () => {
    const app = buildReceiver({
      receiptsFile: join(tmpdir(), 'missing-dir', 'nope', 'receipts.jsonl'),
    });
    const failed = await app.inject({ method: 'POST', url: '/webhooks/alerts', payload: alert });
    expect(failed.statusCode).toBe(500);
    const list = (await app.inject({ url: '/receipts' })).json() as { receipts: unknown[] };
    expect(list.receipts).toHaveLength(0);
  });
});
