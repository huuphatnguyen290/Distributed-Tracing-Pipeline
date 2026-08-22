import { randomUUID } from 'node:crypto';
import { retryWithBackoff, RetryExhaustedError } from '@tracepulse/shared';
import type { Logger } from '@tracepulse/shared';
import { DownstreamError } from '@tracepulse/service-runtime';
import type { ServiceClient } from '@tracepulse/service-runtime';
import type { CreateOrderRequest, Order, OrderStore } from './orders.js';
import { validateOrder } from './orders.js';

export interface DownstreamPolicy {
  timeoutMs: number;
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface CheckoutDependencies {
  inventory: ServiceClient;
  payment: ServiceClient;
  store: OrderStore;
  logger: Logger;
  inventoryPolicy: DownstreamPolicy;
  paymentPolicy: DownstreamPolicy;
  /**
   * Wraps each downstream step. The default just runs it; the telemetry layer
   * replaces it to add a span per step and a retry counter.
   */
  step?: <T>(name: string, fn: (recordRetry: () => void) => Promise<T>) => Promise<T>;
}

export interface CheckoutResult {
  statusCode: number;
  order: Order;
}

interface ReservationResponse {
  reservationId: string;
  lines: Array<{ sku: string; quantity: number; unitPriceCents: number }>;
  totalCents: number;
}

interface AuthorizationResponse {
  authorizationId: string;
  status: string;
  declineReason?: string;
}

const defaultStep = <T>(_name: string, fn: (recordRetry: () => void) => Promise<T>) => fn(() => {});

/**
 * Orchestrates one checkout: validate -> reserve inventory -> authorize payment
 * -> commit reservation. Business rejections (409/402/422) are successful
 * outcomes for availability purposes; dependency failures map to 502/503/504.
 */
export async function runCheckout(
  request: CreateOrderRequest,
  deps: CheckoutDependencies,
): Promise<CheckoutResult> {
  const step = deps.step ?? defaultStep;

  if (request.idempotencyKey) {
    const previous = deps.store.findByIdempotencyKey(request.idempotencyKey);
    if (previous && previous.status !== 'pending') {
      return {
        statusCode: previous.status === 'confirmed' ? 200 : statusForStoredOrder(previous),
        order: previous,
      };
    }
  }

  const now = new Date().toISOString();
  const order: Order = {
    orderId: `ord_${randomUUID().replaceAll('-', '')}`,
    customerId: request.customerId,
    status: 'pending',
    items: request.items.map((i) => ({ ...i })),
    currency: request.currency,
    createdAt: now,
    updatedAt: now,
  };

  const invalid = await step('validate-order', async () => validateOrder(request));
  if (invalid) return finish(deps, order, request, 'rejected', invalid, 422);

  // 1. Reserve inventory (idempotent on orderId, so retries are safe).
  let reservation: ReservationResponse;
  try {
    reservation = await step('reserve-inventory', (recordRetry) =>
      callWithRetry(deps.inventoryPolicy, recordRetry, () =>
        deps.inventory.request<ReservationResponse>({
          method: 'POST',
          path: '/inventory/reservations',
          body: { reservationId: order.orderId, items: request.items },
          timeoutMs: deps.inventoryPolicy.timeoutMs,
        }),
      ),
    ).then((r) => r.body);
  } catch (error) {
    const failure = unwrap(error);
    if (failure instanceof DownstreamError && failure.kind === 'http') {
      if (failure.statusCode === 409)
        return finish(deps, order, request, 'rejected', 'out_of_stock', 409);
      if (failure.statusCode === 422)
        return finish(deps, order, request, 'rejected', 'unknown_sku', 422);
    }
    return finish(deps, order, request, 'failed', 'inventory_unavailable', upstreamStatus(failure));
  }
  order.items = reservation.lines;
  order.totalCents = reservation.totalCents;

  // 2. Authorize payment (idempotent on orderId).
  let authorization: AuthorizationResponse;
  try {
    authorization = await step('authorize-payment', (recordRetry) =>
      callWithRetry(deps.paymentPolicy, recordRetry, () =>
        deps.payment.request<AuthorizationResponse>({
          method: 'POST',
          path: '/payments/authorizations',
          body: {
            orderId: order.orderId,
            amountCents: reservation.totalCents,
            currency: request.currency,
            paymentToken: request.paymentToken,
          },
          timeoutMs: deps.paymentPolicy.timeoutMs,
        }),
      ),
    ).then((r) => r.body);
  } catch (error) {
    const failure = unwrap(error);
    await compensate(deps, order.orderId, { releaseInventory: true, voidPayment: false });
    if (
      failure instanceof DownstreamError &&
      failure.kind === 'http' &&
      failure.statusCode === 402
    ) {
      const reason =
        (failure.body as { declineReason?: string } | undefined)?.declineReason ??
        'payment_declined';
      return finish(deps, order, request, 'declined', reason, 402);
    }
    return finish(deps, order, request, 'failed', 'payment_unavailable', upstreamStatus(failure));
  }
  order.authorizationId = authorization.authorizationId;

  // 3. Commit the reservation. If that fails, undo both sides.
  try {
    await step('commit-reservation', (recordRetry) =>
      callWithRetry(deps.inventoryPolicy, recordRetry, () =>
        deps.inventory.request({
          method: 'POST',
          path: `/inventory/reservations/${order.orderId}/commit`,
          timeoutMs: deps.inventoryPolicy.timeoutMs,
        }),
      ),
    );
  } catch (error) {
    await compensate(deps, order.orderId, { releaseInventory: true, voidPayment: true });
    return finish(
      deps,
      order,
      request,
      'failed',
      'inventory_commit_failed',
      upstreamStatus(unwrap(error)),
    );
  }

  return step('complete-checkout', async () =>
    finish(deps, order, request, 'confirmed', undefined, 201),
  );
}

async function callWithRetry<T>(
  policy: DownstreamPolicy,
  recordRetry: () => void,
  call: () => Promise<T>,
): Promise<T> {
  return retryWithBackoff(call, {
    attempts: policy.attempts,
    baseDelayMs: policy.baseDelayMs,
    maxDelayMs: policy.maxDelayMs,
    jitter: 0.5,
    isRetryable: (error) => error instanceof DownstreamError && error.retryable,
    onRetry: () => recordRetry(),
  });
}

/** Best-effort compensation; both undo calls run concurrently. */
async function compensate(
  deps: CheckoutDependencies,
  orderId: string,
  what: { releaseInventory: boolean; voidPayment: boolean },
): Promise<void> {
  const step = deps.step ?? defaultStep;
  await step('compensate-order', async () => {
    const tasks: Array<Promise<unknown>> = [];
    if (what.releaseInventory) {
      tasks.push(
        deps.inventory.request({
          method: 'POST',
          path: `/inventory/reservations/${orderId}/release`,
          timeoutMs: deps.inventoryPolicy.timeoutMs,
        }),
      );
    }
    if (what.voidPayment) {
      tasks.push(
        deps.payment.request({
          method: 'POST',
          path: `/payments/authorizations/${orderId}/void`,
          timeoutMs: deps.paymentPolicy.timeoutMs,
        }),
      );
    }
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === 'rejected') {
        // Reservations also expire on their own, so a failed release is not fatal.
        deps.logger.warn({ orderId, err: result.reason }, 'compensation step failed');
      }
    }
  });
}

function finish(
  deps: CheckoutDependencies,
  order: Order,
  request: CreateOrderRequest,
  status: Order['status'],
  reason: string | undefined,
  statusCode: number,
): CheckoutResult {
  order.status = status;
  if (reason) order.failureReason = reason;
  deps.store.save(order, request.idempotencyKey);
  return { statusCode, order };
}

function unwrap(error: unknown): unknown {
  return error instanceof RetryExhaustedError ? error.lastError : error;
}

/** Map a dependency failure to the status this service reports upstream. */
export function upstreamStatus(error: unknown): number {
  if (error instanceof DownstreamError) {
    if (error.kind === 'timeout') return 504;
    if (error.kind === 'unavailable') return 503;
    if (error.statusCode === 503) return 503;
    if (error.statusCode === 504) return 504;
    return 502;
  }
  return 500;
}

function statusForStoredOrder(order: Order): number {
  switch (order.failureReason) {
    case 'out_of_stock':
      return 409;
    case 'unknown_sku':
    case 'too_many_units':
    case 'duplicate_sku_lines':
      return 422;
    default:
      return order.status === 'declined' ? 402 : 503;
  }
}
