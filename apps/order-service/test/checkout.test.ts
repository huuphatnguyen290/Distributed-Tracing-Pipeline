import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOrderApp } from '../src/app.js';

interface StubBehaviour {
  reserve?: (attempt: number) => { status: number; body?: unknown; delayMs?: number };
  authorize?: (attempt: number) => { status: number; body?: unknown; delayMs?: number };
}

const opened: FastifyInstance[] = [];
const calls: string[] = [];

async function stubDownstreams(behaviour: StubBehaviour) {
  calls.length = 0;
  const inventory = Fastify();
  const payment = Fastify();
  let reserveAttempts = 0;
  let authorizeAttempts = 0;

  const respond = async (
    reply: FastifyReply,
    r: { status: number; body?: unknown; delayMs?: number },
  ) => {
    if (r.delayMs) await new Promise((resolve) => setTimeout(resolve, r.delayMs));
    return reply.code(r.status).send(r.body ?? {});
  };

  inventory.post('/inventory/reservations', async (req, reply) => {
    calls.push('reserve');
    const body = req.body as { reservationId: string };
    const r = behaviour.reserve?.(++reserveAttempts) ?? {
      status: 201,
      body: {
        reservationId: body.reservationId,
        lines: [{ sku: 'SKU-A', quantity: 1, unitPriceCents: 1500 }],
        totalCents: 1500,
      },
    };
    return respond(reply, r);
  });
  inventory.post('/inventory/reservations/:id/commit', async () => {
    calls.push('commit');
    return { status: 'committed' };
  });
  inventory.post('/inventory/reservations/:id/release', async () => {
    calls.push('release');
    return { status: 'released' };
  });
  payment.post('/payments/authorizations', async (_req, reply) => {
    calls.push('authorize');
    const r = behaviour.authorize?.(++authorizeAttempts) ?? {
      status: 201,
      body: { authorizationId: 'auth-1', status: 'approved' },
    };
    return respond(reply, r);
  });
  payment.post('/payments/authorizations/:id/void', async () => {
    calls.push('void');
    return { status: 'voided' };
  });

  const inventoryUrl = await inventory.listen({ port: 0, host: '127.0.0.1' });
  const paymentUrl = await payment.listen({ port: 0, host: '127.0.0.1' });
  opened.push(inventory, payment);

  const policy = { timeoutMs: 200, attempts: 3, baseDelayMs: 1, maxDelayMs: 5 };
  const { service } = buildOrderApp({
    service: { version: 't', environment: 'test', logLevel: 'silent' },
    inventoryUrl,
    paymentUrl,
    inventoryPolicy: policy,
    paymentPolicy: { ...policy, attempts: 2 },
  });
  opened.push(service.app);
  return service.app;
}

const order = {
  customerId: 'cus_abc123',
  items: [{ sku: 'SKU-A', quantity: 1 }],
  currency: 'USD',
  paymentToken: 'tok_visa',
};

afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});

describe('order checkout orchestration', () => {
  it('confirms an order when every step succeeds', async () => {
    const app = await stubDownstreams({});
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      status: 'confirmed',
      totalCents: 1500,
      authorizationId: 'auth-1',
    });
    expect(calls).toEqual(['reserve', 'authorize', 'commit']);

    const fetched = await app.inject(`/orders/${res.json().orderId}`);
    expect(fetched.json().status).toBe('confirmed');
  });

  it('returns 409 when inventory is short and never charges', async () => {
    const app = await stubDownstreams({
      reserve: () => ({ status: 409, body: { error: 'insufficient_stock' } }),
    });
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(409);
    expect(calls).toEqual(['reserve']);
  });

  it('releases the reservation when payment is declined', async () => {
    const app = await stubDownstreams({
      authorize: () => ({
        status: 402,
        body: { status: 'declined', declineReason: 'card_declined' },
      }),
    });
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ status: 'declined', failureReason: 'card_declined' });
    expect(calls).toEqual(['reserve', 'authorize', 'release']);
  });

  it('retries transient inventory failures', async () => {
    const app = await stubDownstreams({
      reserve: (attempt) =>
        attempt < 3
          ? { status: 503 }
          : { status: 201, body: { reservationId: 'x', lines: [], totalCents: 100 } },
    });
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(201);
    expect(calls.filter((c) => c === 'reserve')).toHaveLength(3);
  });

  it('maps payment timeouts to 504 after retrying', async () => {
    const app = await stubDownstreams({ authorize: () => ({ status: 201, delayMs: 400 }) });
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ status: 'failed', failureReason: 'payment_unavailable' });
    expect(calls.filter((c) => c === 'authorize')).toHaveLength(2);
    expect(calls).toContain('release');
  });

  it('maps a payment provider 502 to 502', async () => {
    const app = await stubDownstreams({ authorize: () => ({ status: 502 }) });
    const res = await app.inject({ method: 'POST', url: '/orders', payload: order });
    expect(res.statusCode).toBe(502);
  });

  it('rejects malformed orders without calling dependencies', async () => {
    const app = await stubDownstreams({});
    const res = await app.inject({
      method: 'POST',
      url: '/orders',
      payload: { ...order, customerId: 'jane@example.com' },
    });
    expect(res.statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('replays the stored outcome for a repeated idempotency key', async () => {
    const app = await stubDownstreams({});
    const payload = { ...order, idempotencyKey: 'idem-key-0001' };
    const first = await app.inject({ method: 'POST', url: '/orders', payload });
    const second = await app.inject({ method: 'POST', url: '/orders', payload });
    expect(second.statusCode).toBe(200);
    expect(second.json().orderId).toBe(first.json().orderId);
    expect(calls.filter((c) => c === 'reserve')).toHaveLength(1);
  });
});
