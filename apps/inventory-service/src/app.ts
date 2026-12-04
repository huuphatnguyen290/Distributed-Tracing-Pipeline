import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import { sleep } from '@tracepulse/shared';
import { withSpan } from '@tracepulse/telemetry';
import { createService } from '@tracepulse/service-runtime';
import type { Service, ServiceOptions } from '@tracepulse/service-runtime';
import { InsufficientStockError, InventoryStore, UnknownSkuError } from './inventory-store.js';
import type { InventoryStoreOptions } from './inventory-store.js';

const reservationBody = z.object({
  reservationId: z.string().min(1).max(64),
  items: z
    .array(z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(100) }))
    .min(1)
    .max(25),
});

export interface InventoryAppOptions {
  service: Omit<ServiceOptions, 'name'>;
  store: InventoryStoreOptions;
  /** Simulated storage round trip per SKU lookup. */
  dbLatencyMs: number;
  dbLatencyJitterMs: number;
  /** Probability that a reservation fails with a simulated shortage regardless of stock. */
  shortageRate: number;
  random?: () => number;
}

export function buildInventoryApp(options: InventoryAppOptions): {
  service: Service;
  store: InventoryStore;
} {
  const service = createService({ name: 'inventory-service', ...options.service });
  const store = new InventoryStore(options.store);
  const random = options.random ?? Math.random;
  const { app } = service;

  /**
   * Simulated storage round trip, traced like a database call so traces show
   * where inventory time goes.
   */
  const simulateDbRoundTrip = (operation: 'SELECT' | 'UPDATE', spanName: string, sku?: string) =>
    withSpan(
      spanName,
      {
        attributes: {
          'db.system.name': 'other_sql',
          'db.namespace': 'inventory',
          'db.operation.name': operation,
          ...(sku && { 'inventory.sku': sku }),
        },
      },
      async () => {
        const jitter = options.dbLatencyJitterMs
          ? (random() * 2 - 1) * options.dbLatencyJitterMs
          : 0;
        const delay = Math.max(0, Math.round(options.dbLatencyMs + jitter));
        if (delay > 0) await sleep(delay);
      },
    );

  /** Look up every requested SKU concurrently, the way a real store would fan out reads. */
  const lookupStock = async (skus: string[]) =>
    Promise.all(
      skus.map(async (sku) => {
        await simulateDbRoundTrip('SELECT', 'inventory.lookup', sku);
        return { sku, available: store.available(sku) };
      }),
    );

  app.get<{ Params: { sku: string } }>('/inventory/items/:sku', async (request, reply) => {
    try {
      const [result] = await lookupStock([request.params.sku]);
      return result;
    } catch (error) {
      if (error instanceof UnknownSkuError) return reply.code(404).send({ error: 'unknown_sku' });
      throw error;
    }
  });

  app.post('/inventory/reservations', async (request, reply) => {
    const parsed = reservationBody.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const { reservationId, items } = parsed.data;

    const existing = store.getReservation(reservationId);
    if (existing && (existing.status === 'held' || existing.status === 'committed')) {
      return reply.code(200).send(existing);
    }

    try {
      await withSpan(
        'inventory.check-availability',
        { attributes: { 'inventory.line_count': items.length } },
        () => lookupStock([...new Set(items.map((i) => i.sku))]),
      );
      if (options.shortageRate > 0 && random() < options.shortageRate) {
        const sku = items[0]!.sku;
        throw new InsufficientStockError(sku, items[0]!.quantity, 0);
      }
      const reservation = await withSpan('inventory.reserve', {}, async (span) => {
        await simulateDbRoundTrip('UPDATE', 'inventory.write-reservation');
        const created = store.reserve(reservationId, items);
        span.setAttribute(
          'inventory.units_reserved',
          created.lines.reduce((n, l) => n + l.quantity, 0),
        );
        return created;
      });
      return reply.code(201).send(reservation);
    } catch (error) {
      if (error instanceof UnknownSkuError) {
        return reply.code(422).send({ error: 'unknown_sku', sku: error.sku });
      }
      if (error instanceof InsufficientStockError) {
        // A shortage is a business outcome, not a service failure.
        trace.getActiveSpan()?.setAttribute('inventory.outcome', 'insufficient_stock');
        return reply
          .code(409)
          .send({ error: 'insufficient_stock', sku: error.sku, available: error.available });
      }
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>(
    '/inventory/reservations/:id/commit',
    async (request, reply) => {
      await simulateDbRoundTrip('UPDATE', 'inventory.commit-reservation');
      const reservation = store.commit(request.params.id);
      if (!reservation) return reply.code(404).send({ error: 'reservation_not_found' });
      if (reservation.status !== 'committed') {
        return reply.code(409).send({ error: 'reservation_not_held', status: reservation.status });
      }
      return reservation;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/inventory/reservations/:id/release',
    async (request, reply) => {
      await simulateDbRoundTrip('UPDATE', 'inventory.release-reservation');
      const reservation = store.release(request.params.id);
      if (!reservation) return reply.code(404).send({ error: 'reservation_not_found' });
      return reservation;
    },
  );

  return { service, store };
}
