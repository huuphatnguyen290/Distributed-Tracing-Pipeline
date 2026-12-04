import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createService } from '@tracepulse/service-runtime';
import { markSpanFailed, SpanKind, withSpan } from '@tracepulse/telemetry';
import type { Service, ServiceOptions } from '@tracepulse/service-runtime';
import { SimulatedPaymentProvider } from './provider.js';
import type { ProviderOptions } from './provider.js';

const authorizationBody = z.object({
  orderId: z.string().min(1).max(64),
  amountCents: z.number().int().positive().max(100_000_000),
  currency: z.enum(['USD', 'EUR', 'GBP', 'CAD', 'AUD']),
  /** Opaque simulated token such as `tok_visa`. Never a card number. */
  paymentToken: z.string().regex(/^tok_[a-z0-9_]{1,40}$/),
});

export interface Authorization {
  authorizationId: string;
  orderId: string;
  status: 'approved' | 'declined' | 'voided';
  amountCents: number;
  currency: string;
  declineReason?: string;
  providerReference?: string;
  createdAt: string;
}

export interface PaymentAppOptions {
  service: Omit<ServiceOptions, 'name'>;
  provider: ProviderOptions;
  maxStoredAuthorizations?: number;
}

export function buildPaymentApp(options: PaymentAppOptions): Service {
  const service = createService({ name: 'payment-service', ...options.service });
  const provider = new SimulatedPaymentProvider(options.provider);
  const authorizations = new Map<string, Authorization>();
  const maxStored = options.maxStoredAuthorizations ?? 100_000;
  const { app } = service;

  const remember = (auth: Authorization) => {
    authorizations.set(auth.orderId, auth);
    if (authorizations.size > maxStored) {
      const oldest = authorizations.keys().next().value;
      if (oldest !== undefined) authorizations.delete(oldest);
    }
  };

  app.post('/payments/authorizations', async (request, reply) => {
    const parsed = authorizationBody.safeParse(request.body);
    if (!parsed.success) {
      // Do not echo the payload back: it contains the payment token.
      return reply.code(400).send({
        error: 'invalid_request',
        fields: parsed.error.issues.map((i) => i.path.join('.')),
      });
    }
    const body = parsed.data;

    // Idempotent on orderId: a retried call returns the original decision.
    const existing = authorizations.get(body.orderId);
    if (existing && existing.status !== 'voided') {
      return reply.code(existing.status === 'approved' ? 200 : 402).send(existing);
    }

    const result = await withSpan(
      'payment.authorize',
      {
        attributes: {
          'payment.provider': 'simulator',
          'payment.currency': body.currency,
          'payment.amount_cents': body.amountCents,
        },
      },
      async (span) => {
        // The call to the (simulated) card processor is an outbound dependency.
        const outcome = await withSpan(
          'payment-provider.authorize',
          {
            kind: SpanKind.CLIENT,
            attributes: {
              'peer.service': 'payment-simulator',
              'server.address': 'simulator.local',
            },
          },
          async (providerSpan) => {
            const r = await provider.authorize(body);
            providerSpan.setAttribute('payment.outcome', r.outcome);
            if (r.outcome === 'provider_error') markSpanFailed(providerSpan, 'provider_error');
            if (r.outcome === 'provider_timeout') markSpanFailed(providerSpan, 'timeout');
            return r;
          },
        );
        span.setAttribute('payment.outcome', outcome.outcome);
        if (outcome.outcome === 'declined')
          span.setAttribute('payment.decline_reason', outcome.reason);
        if (outcome.outcome === 'provider_error' || outcome.outcome === 'provider_timeout') {
          markSpanFailed(span, outcome.outcome);
        }
        return outcome;
      },
    );
    switch (result.outcome) {
      case 'provider_timeout':
        return reply.code(504).send({ error: 'payment_provider_timeout' });
      case 'provider_error':
        return reply.code(502).send({ error: 'payment_provider_error' });
      case 'declined': {
        const auth: Authorization = {
          authorizationId: randomUUID(),
          orderId: body.orderId,
          status: 'declined',
          amountCents: body.amountCents,
          currency: body.currency,
          declineReason: result.reason,
          createdAt: new Date().toISOString(),
        };
        remember(auth);
        return reply.code(402).send(auth);
      }
      case 'approved': {
        const auth: Authorization = {
          authorizationId: randomUUID(),
          orderId: body.orderId,
          status: 'approved',
          amountCents: body.amountCents,
          currency: body.currency,
          providerReference: result.providerReference,
          createdAt: new Date().toISOString(),
        };
        remember(auth);
        return reply.code(201).send(auth);
      }
    }
  });

  app.get<{ Params: { orderId: string } }>(
    '/payments/authorizations/:orderId',
    async (request, reply) => {
      const auth = authorizations.get(request.params.orderId);
      if (!auth) return reply.code(404).send({ error: 'authorization_not_found' });
      return auth;
    },
  );

  app.post<{ Params: { orderId: string } }>(
    '/payments/authorizations/:orderId/void',
    async (request, reply) => {
      const auth = authorizations.get(request.params.orderId);
      if (!auth) return reply.code(404).send({ error: 'authorization_not_found' });
      if (auth.status === 'approved') auth.status = 'voided';
      return auth;
    },
  );

  return service;
}
