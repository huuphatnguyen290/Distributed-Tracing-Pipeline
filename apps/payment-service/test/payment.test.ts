import { afterEach, describe, expect, it } from 'vitest';
import { buildPaymentApp } from '../src/app.js';
import type { ProviderOptions } from '../src/provider.js';
import { SimulatedPaymentProvider, riskScore } from '../src/provider.js';

const baseProvider: ProviderOptions = {
  latencyMs: 0,
  latencyJitterMs: 0,
  failureRate: 0,
  slowRate: 0,
  slowLatencyMs: 50,
  timeoutMs: 20,
  riskDeclineRate: 0,
  maxAmountCents: 500_000,
  random: () => 0.5,
};

describe('SimulatedPaymentProvider', () => {
  const authorize = (
    overrides: Partial<ProviderOptions>,
    req: Partial<{ orderId: string; amountCents: number; paymentToken: string }> = {},
  ) =>
    new SimulatedPaymentProvider({ ...baseProvider, ...overrides }).authorize({
      orderId: 'o-1',
      amountCents: 1000,
      paymentToken: 'tok_visa',
      ...req,
    });

  it('approves ordinary requests', async () => {
    expect((await authorize({})).outcome).toBe('approved');
  });

  it('declines by token, amount and risk', async () => {
    expect(await authorize({}, { paymentToken: 'tok_decline_insufficient' })).toMatchObject({
      reason: 'card_declined',
    });
    expect(await authorize({}, { amountCents: 600_000 })).toMatchObject({
      reason: 'amount_limit_exceeded',
    });
    expect(await authorize({ riskDeclineRate: 1 })).toMatchObject({ reason: 'risk_rejected' });
  });

  it('times out when the provider is slower than the timeout', async () => {
    expect((await authorize({ slowRate: 1 })).outcome).toBe('provider_timeout');
  });

  it('surfaces provider errors', async () => {
    expect((await authorize({ failureRate: 1 })).outcome).toBe('provider_error');
  });

  it('derives a stable risk score per order', () => {
    expect(riskScore('abc')).toBe(riskScore('abc'));
    expect(riskScore('abc')).toBeGreaterThanOrEqual(0);
    expect(riskScore('abc')).toBeLessThan(1);
  });
});

describe('payment HTTP API', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => close?.());

  const build = (provider: Partial<ProviderOptions> = {}) => {
    const service = buildPaymentApp({
      service: { version: 't', environment: 'test', logLevel: 'silent' },
      provider: { ...baseProvider, ...provider },
    });
    close = () => service.app.close();
    return service.app;
  };
  const payload = {
    orderId: 'order-9',
    amountCents: 4200,
    currency: 'USD',
    paymentToken: 'tok_visa',
  };

  it('authorizes once and replays the decision on retry', async () => {
    const app = build();
    const first = await app.inject({ method: 'POST', url: '/payments/authorizations', payload });
    expect(first.statusCode).toBe(201);
    const retry = await app.inject({ method: 'POST', url: '/payments/authorizations', payload });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().authorizationId).toBe(first.json().authorizationId);
  });

  it('returns 402 for declines', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/payments/authorizations',
      payload: { ...payload, paymentToken: 'tok_decline' },
    });
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ status: 'declined', declineReason: 'card_declined' });
  });

  it('maps provider failures to 502 and 504', async () => {
    expect(
      (
        await build({ failureRate: 1 }).inject({
          method: 'POST',
          url: '/payments/authorizations',
          payload,
        })
      ).statusCode,
    ).toBe(502);
    await close?.();
    expect(
      (
        await build({ slowRate: 1 }).inject({
          method: 'POST',
          url: '/payments/authorizations',
          payload,
        })
      ).statusCode,
    ).toBe(504);
  });

  it('voids an approved authorization', async () => {
    const app = build();
    await app.inject({ method: 'POST', url: '/payments/authorizations', payload });
    const voided = await app.inject({
      method: 'POST',
      url: '/payments/authorizations/order-9/void',
    });
    expect(voided.json().status).toBe('voided');
  });

  it('rejects anything that looks like raw card data without echoing it', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/payments/authorizations',
      payload: { ...payload, paymentToken: '4111111111111111' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('4111');
  });
});
