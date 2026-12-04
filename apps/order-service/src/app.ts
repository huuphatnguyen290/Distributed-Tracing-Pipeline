import { trace } from '@opentelemetry/api';
import { createService, ServiceClient } from '@tracepulse/service-runtime';
import type { Service, ServiceOptions } from '@tracepulse/service-runtime';
import { runCheckout } from './checkout.js';
import type { CheckoutDependencies, DownstreamPolicy } from './checkout.js';
import { OrderStore, createOrderBody } from './orders.js';

export interface OrderAppOptions {
  service: Omit<ServiceOptions, 'name' | 'readinessChecks'>;
  inventoryUrl: string;
  paymentUrl: string;
  inventoryPolicy: DownstreamPolicy;
  paymentPolicy: DownstreamPolicy;
  step?: CheckoutDependencies['step'];
}

export function buildOrderApp(options: OrderAppOptions): { service: Service; store: OrderStore } {
  const inventory = new ServiceClient('inventory-service', options.inventoryUrl);
  const payment = new ServiceClient('payment-service', options.paymentUrl);
  const store = new OrderStore();

  const healthCheck = (client: ServiceClient) => async () => {
    await client.request({ path: '/health', timeoutMs: 1000 });
  };

  const service = createService({
    name: 'order-service',
    ...options.service,
    readinessChecks: [
      { name: 'inventory-service', check: healthCheck(inventory) },
      { name: 'payment-service', check: healthCheck(payment) },
    ],
  });

  const deps: CheckoutDependencies = {
    inventory,
    payment,
    store,
    logger: service.logger,
    inventoryPolicy: options.inventoryPolicy,
    paymentPolicy: options.paymentPolicy,
    ...(options.step && { step: options.step }),
  };

  service.app.post('/orders', async (request, reply) => {
    const parsed = createOrderBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        fields: parsed.error.issues.map((i) => i.path.join('.')),
      });
    }
    const result = await runCheckout(parsed.data, deps);
    trace.getActiveSpan()?.setAttributes({
      'order.id': result.order.orderId,
      'order.status': result.order.status,
      ...(result.order.failureReason && { 'order.failure_reason': result.order.failureReason }),
    });
    return reply.code(result.statusCode).send(result.order);
  });

  service.app.get<{ Params: { orderId: string } }>('/orders/:orderId', async (request, reply) => {
    const order = store.get(request.params.orderId);
    if (!order) return reply.code(404).send({ error: 'order_not_found' });
    return order;
  });

  return { service, store };
}
