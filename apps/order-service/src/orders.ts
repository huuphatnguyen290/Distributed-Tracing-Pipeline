import { z } from 'zod';

export const createOrderBody = z.object({
  /** Opaque customer reference; never an email or name. */
  customerId: z.string().regex(/^cus_[A-Za-z0-9]{1,32}$/),
  items: z
    .array(z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(100) }))
    .min(1)
    .max(25),
  currency: z.enum(['USD', 'EUR', 'GBP', 'CAD', 'AUD']),
  paymentToken: z.string().regex(/^tok_[a-z0-9_]{1,40}$/),
  idempotencyKey: z.string().min(8).max(64).optional(),
});

export type CreateOrderRequest = z.infer<typeof createOrderBody>;

export type OrderStatus = 'pending' | 'confirmed' | 'rejected' | 'declined' | 'failed';

export interface Order {
  orderId: string;
  customerId: string;
  status: OrderStatus;
  items: Array<{ sku: string; quantity: number; unitPriceCents?: number }>;
  totalCents?: number;
  currency: string;
  failureReason?: string;
  authorizationId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Bounded in-memory order store; the oldest orders are evicted first. */
export class OrderStore {
  private readonly orders = new Map<string, Order>();
  private readonly idempotencyKeys = new Map<string, string>();

  constructor(private readonly maxOrders = 100_000) {}

  get(orderId: string): Order | undefined {
    return this.orders.get(orderId);
  }

  findByIdempotencyKey(key: string): Order | undefined {
    const orderId = this.idempotencyKeys.get(key);
    return orderId ? this.orders.get(orderId) : undefined;
  }

  save(order: Order, idempotencyKey?: string): void {
    order.updatedAt = new Date().toISOString();
    this.orders.set(order.orderId, order);
    if (idempotencyKey) this.idempotencyKeys.set(idempotencyKey, order.orderId);
    while (this.orders.size > this.maxOrders) {
      const oldest = this.orders.keys().next().value;
      if (oldest === undefined) break;
      this.orders.delete(oldest);
    }
    while (this.idempotencyKeys.size > this.maxOrders) {
      const oldest = this.idempotencyKeys.keys().next().value;
      if (oldest === undefined) break;
      this.idempotencyKeys.delete(oldest);
    }
  }
}

/** Business-level validation beyond the schema. */
export function validateOrder(request: CreateOrderRequest): string | undefined {
  const totalUnits = request.items.reduce((sum, item) => sum + item.quantity, 0);
  if (totalUnits > 200) return 'too_many_units';
  const skus = new Set(request.items.map((i) => i.sku));
  if (skus.size !== request.items.length) return 'duplicate_sku_lines';
  return undefined;
}
