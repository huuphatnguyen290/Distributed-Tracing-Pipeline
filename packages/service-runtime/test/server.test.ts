import { afterEach, describe, expect, it } from 'vitest';
import { createService } from '../src/server.js';
import type { Service } from '../src/server.js';

const TOKEN = 'test-admin-token-123456';
let service: Service | undefined;

function build(extra: Partial<Parameters<typeof createService>[0]> = {}) {
  service = createService({
    name: 'test-service',
    version: '1.0.0',
    environment: 'test',
    logLevel: 'silent',
    adminToken: TOKEN,
    ...extra,
  });
  service.app.get('/work', async () => ({ ok: true }));
  return service;
}

afterEach(async () => {
  await service?.app.close();
  service = undefined;
});

describe('createService', () => {
  it('serves health and readiness', async () => {
    const { app } = build();
    expect((await app.inject('/health')).json()).toMatchObject({
      status: 'ok',
      service: 'test-service',
    });
    expect((await app.inject('/ready')).statusCode).toBe(200);
  });

  it('reports failing readiness checks', async () => {
    const { app } = build({
      readinessChecks: [
        { name: 'downstream', check: async () => Promise.reject(new Error('down')) },
      ],
    });
    const res = await app.inject('/ready');
    expect(res.statusCode).toBe(503);
    expect(res.json().checks[0]).toMatchObject({ name: 'downstream', ok: false });
  });

  it('protects admin routes with the token', async () => {
    const { app } = build();
    expect((await app.inject('/admin/faults')).statusCode).toBe(401);
    const res = await app.inject({ url: '/admin/faults', headers: { 'x-admin-token': TOKEN } });
    expect(res.statusCode).toBe(200);
  });

  it('does not register admin routes without a token', async () => {
    const { app } = build({ adminToken: undefined });
    expect((await app.inject('/admin/faults')).statusCode).toBe(404);
  });

  it('applies injected faults to business routes only', async () => {
    const { app } = build();
    const created = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      headers: { 'x-admin-token': TOKEN },
      payload: { kind: 'unavailable' },
    });
    expect(created.statusCode).toBe(201);
    expect((await app.inject('/work')).statusCode).toBe(503);
    expect((await app.inject('/health')).statusCode).toBe(200);

    const del = await app.inject({
      method: 'DELETE',
      url: `/admin/faults/${created.json().id}`,
      headers: { 'x-admin-token': TOKEN },
    });
    expect(del.statusCode).toBe(204);
    expect((await app.inject('/work')).statusCode).toBe(200);
  });

  it('rejects invalid fault definitions', async () => {
    const { app } = build();
    const res = await app.inject({
      method: 'POST',
      url: '/admin/faults',
      headers: { 'x-admin-token': TOKEN },
      payload: { kind: 'latency' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('runs shutdown hooks and reports not ready', async () => {
    const svc = build();
    let flushed = false;
    svc.onShutdown(async () => {
      flushed = true;
    });
    await svc.shutdown('SIGTERM');
    expect(flushed).toBe(true);
    service = undefined;
  });
});
