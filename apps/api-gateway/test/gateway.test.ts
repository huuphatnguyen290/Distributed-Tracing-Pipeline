import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../src/app.js';

const opened: FastifyInstance[] = [];
let lastOrderBody: Record<string, unknown> | undefined;

async function gatewayWith(orderResponse: { status: number; body?: unknown; delayMs?: number }) {
  const orders = Fastify();
  orders.post('/orders', async (request, reply) => {
    lastOrderBody = request.body as Record<string, unknown>;
    if (orderResponse.delayMs) await new Promise((r) => setTimeout(r, orderResponse.delayMs));
    return reply.code(orderResponse.status).send(orderResponse.body ?? {});
  });
  orders.get('/orders/:id', async () => ({
    orderId: 'x',
    status: 'confirmed',
    customerId: 'cus_1',
  }));
  const url = await orders.listen({ port: 0, host: '127.0.0.1' });
  const gateway = buildGatewayApp({
    service: { version: 't', environment: 'test', logLevel: 'silent' },
    orderServiceUrl: url,
    orderTimeoutMs: 150,
  });
  opened.push(orders, gateway.app);
  return gateway.app;
}

const checkout = {
  customerId: 'cus_42',
  items: [{ sku: 'SKU-CABLE-06', quantity: 2 }],
  currency: 'USD',
  paymentToken: 'tok_visa',
};

afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
  lastOrderBody = undefined;
});

describe('api gateway', () => {
  it('forwards checkouts and hides internal fields', async () => {
    const app = await gatewayWith({
      status: 201,
      body: { orderId: 'ord_1', status: 'confirmed', customerId: 'cus_42', authorizationId: 'a' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/checkout',
      payload: checkout,
      headers: { 'idempotency-key': 'key-12345678' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ orderId: 'ord_1', status: 'confirmed' });
    expect(lastOrderBody).toMatchObject({ idempotencyKey: 'key-12345678' });
  });

  it.each([402, 409, 422])('passes business outcome %d through', async (status) => {
    const app = await gatewayWith({ status, body: { status: 'rejected' } });
    const res = await app.inject({ method: 'POST', url: '/api/checkout', payload: checkout });
    expect(res.statusCode).toBe(status);
  });

  it.each([
    [500, 502],
    [502, 502],
    [503, 503],
    [504, 504],
  ])('maps order-service %d to %d', async (upstream, expected) => {
    const app = await gatewayWith({ status: upstream });
    const res = await app.inject({ method: 'POST', url: '/api/checkout', payload: checkout });
    expect(res.statusCode).toBe(expected);
  });

  it('returns 504 when the order service is too slow', async () => {
    const app = await gatewayWith({ status: 201, delayMs: 400 });
    const res = await app.inject({ method: 'POST', url: '/api/checkout', payload: checkout });
    expect(res.statusCode).toBe(504);
  });

  it('returns 503 when the order service is unreachable', async () => {
    const gateway = buildGatewayApp({
      service: { version: 't', environment: 'test', logLevel: 'silent' },
      orderServiceUrl: 'http://127.0.0.1:1',
      orderTimeoutMs: 500,
    });
    opened.push(gateway.app);
    const res = await gateway.app.inject({
      method: 'POST',
      url: '/api/checkout',
      payload: checkout,
    });
    expect(res.statusCode).toBe(503);
  });

  it('validates the payload and idempotency key', async () => {
    const app = await gatewayWith({ status: 201 });
    const bad = await app.inject({
      method: 'POST',
      url: '/api/checkout',
      payload: { ...checkout, items: [] },
      headers: { 'idempotency-key': 'x' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().fields).toEqual(['items', 'Idempotency-Key']);
    expect(lastOrderBody).toBeUndefined();
  });

  it('validates order ids before forwarding lookups', async () => {
    const app = await gatewayWith({ status: 201 });
    expect((await app.inject('/api/orders/ord_%27%20OR%201=1')).statusCode).toBe(400);
  });
});
