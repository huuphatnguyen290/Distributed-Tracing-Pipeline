import { z } from 'zod';
import { createService, DownstreamError, ServiceClient } from '@tracepulse/service-runtime';
import type { FastifyReply } from 'fastify';
import { withBaggage } from '@tracepulse/telemetry';
import type { Service, ServiceOptions } from '@tracepulse/service-runtime';

const checkoutBody = z.object({
  customerId: z.string().regex(/^cus_[A-Za-z0-9]{1,32}$/),
  items: z
    .array(z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(100) }))
    .min(1)
    .max(25),
  currency: z.enum(['USD', 'EUR', 'GBP', 'CAD', 'AUD']),
  paymentToken: z.string().regex(/^tok_[a-z0-9_]{1,40}$/),
});

const idempotencyKeyHeader = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/)
  .optional();

/** Statuses from the order service that describe a business outcome and pass through unchanged. */
const PASS_THROUGH = new Set([200, 201, 400, 402, 404, 409, 422]);

export interface GatewayOptions {
  service: Omit<ServiceOptions, 'name' | 'readinessChecks'>;
  orderServiceUrl: string;
  orderTimeoutMs: number;
}

export function buildGatewayApp(options: GatewayOptions): Service {
  const orders = new ServiceClient('order-service', options.orderServiceUrl);
  const service = createService({
    name: 'api-gateway',
    ...options.service,
    readinessChecks: [
      {
        name: 'order-service',
        check: async () => {
          await orders.request({ path: '/health', timeoutMs: 1000 });
        },
      },
    ],
  });
  const { app } = service;

  app.post('/api/checkout', async (request, reply) => {
    const body = checkoutBody.safeParse(request.body);
    const idempotencyKey = idempotencyKeyHeader.safeParse(request.headers['idempotency-key']);
    if (!body.success || !idempotencyKey.success) {
      const fields = [
        ...(body.success ? [] : body.error.issues.map((i) => i.path.join('.'))),
        ...(idempotencyKey.success ? [] : ['Idempotency-Key']),
      ];
      return reply.code(400).send({ error: 'invalid_request', fields });
    }

    // Propagate the caller channel (web, mobile, loadgen) to every downstream span.
    const channelHeader = request.headers['x-client-channel'];
    const channel = typeof channelHeader === 'string' ? channelHeader : 'web';

    try {
      const result = await withBaggage('client.channel', channel, () =>
        orders.request<Record<string, unknown>>({
          method: 'POST',
          path: '/orders',
          body: {
            ...body.data,
            ...(idempotencyKey.data && { idempotencyKey: idempotencyKey.data }),
          },
          timeoutMs: options.orderTimeoutMs,
        }),
      );
      return reply.code(result.statusCode).send(toPublicOrder(result.body));
    } catch (error) {
      return sendDownstreamFailure(reply, error);
    }
  });

  app.get<{ Params: { orderId: string } }>('/api/orders/:orderId', async (request, reply) => {
    if (!/^ord_[a-f0-9]{32}$/.test(request.params.orderId)) {
      return reply.code(400).send({ error: 'invalid_order_id' });
    }
    try {
      const result = await orders.request<Record<string, unknown>>({
        path: `/orders/${request.params.orderId}`,
        timeoutMs: 2000,
      });
      return toPublicOrder(result.body);
    } catch (error) {
      return sendDownstreamFailure(reply, error);
    }
  });

  return service;
}

function sendDownstreamFailure(reply: FastifyReply, error: unknown) {
  if (!(error instanceof DownstreamError)) throw error;
  if (error.kind === 'http' && error.statusCode && PASS_THROUGH.has(error.statusCode)) {
    return reply.code(error.statusCode).send(toPublicOrder(error.body as Record<string, unknown>));
  }
  const status = gatewayStatus(error);
  return reply.code(status).send({
    error:
      status === 504 ? 'upstream_timeout' : status === 503 ? 'upstream_unavailable' : 'bad_gateway',
  });
}

/** Map an order-service failure to the status returned to the client. */
export function gatewayStatus(error: DownstreamError): number {
  if (error.kind === 'timeout') return 504;
  if (error.kind === 'unavailable') return 503;
  if (error.statusCode === 503 || error.statusCode === 504) return error.statusCode;
  return 502;
}

/** Strip internal fields (customer reference, authorization ids) from responses. */
function toPublicOrder(order: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!order) return {};
  const { customerId: _customerId, authorizationId: _authorizationId, ...rest } = order;
  return rest;
}
