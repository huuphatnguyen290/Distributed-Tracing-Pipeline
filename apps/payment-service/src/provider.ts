import { createHash } from 'node:crypto';
import { sleep } from '@tracepulse/shared';

/**
 * Stand-in for a third-party card processor. Nothing here touches real
 * payment data: tokens are opaque strings and are never stored or logged.
 */
export interface ProviderOptions {
  latencyMs: number;
  latencyJitterMs: number;
  /** Probability the provider answers with an error (HTTP 5xx from the provider). */
  failureRate: number;
  /** Probability the provider is very slow on a given call. */
  slowRate: number;
  slowLatencyMs: number;
  /** How long we wait for the provider before giving up. */
  timeoutMs: number;
  /** Fraction of orders the risk engine rejects, decided deterministically per order id. */
  riskDeclineRate: number;
  maxAmountCents: number;
  random?: () => number;
}

export type ProviderResult =
  | { outcome: 'approved'; providerReference: string; latencyMs: number }
  | {
      outcome: 'declined';
      reason: 'card_declined' | 'amount_limit_exceeded' | 'risk_rejected';
      latencyMs: number;
    }
  | { outcome: 'provider_error'; latencyMs: number }
  | { outcome: 'provider_timeout'; latencyMs: number };

export class SimulatedPaymentProvider {
  private readonly random: () => number;

  constructor(private readonly options: ProviderOptions) {
    this.random = options.random ?? Math.random;
  }

  async authorize(request: {
    orderId: string;
    amountCents: number;
    paymentToken: string;
  }): Promise<ProviderResult> {
    const o = this.options;
    const jitter = o.latencyJitterMs ? (this.random() * 2 - 1) * o.latencyJitterMs : 0;
    let latency = Math.max(0, Math.round(o.latencyMs + jitter));
    if (o.slowRate > 0 && this.random() < o.slowRate) latency = o.slowLatencyMs;

    if (latency > o.timeoutMs) {
      await sleep(o.timeoutMs);
      return { outcome: 'provider_timeout', latencyMs: o.timeoutMs };
    }
    await sleep(latency);

    if (o.failureRate > 0 && this.random() < o.failureRate)
      return { outcome: 'provider_error', latencyMs: latency };
    if (request.paymentToken.startsWith('tok_decline')) {
      return { outcome: 'declined', reason: 'card_declined', latencyMs: latency };
    }
    if (request.amountCents > o.maxAmountCents) {
      return { outcome: 'declined', reason: 'amount_limit_exceeded', latencyMs: latency };
    }
    if (riskScore(request.orderId) < o.riskDeclineRate) {
      return { outcome: 'declined', reason: 'risk_rejected', latencyMs: latency };
    }
    return {
      outcome: 'approved',
      providerReference: `sim_${createHash('sha256').update(request.orderId).digest('hex').slice(0, 16)}`,
      latencyMs: latency,
    };
  }
}

/** Stable pseudo-random score in [0, 1) derived from the order id. */
export function riskScore(orderId: string): number {
  return createHash('sha256').update(`risk:${orderId}`).digest().readUInt32BE(0) / 2 ** 32;
}
