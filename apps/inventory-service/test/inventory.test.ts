import { afterEach, describe, expect, it } from 'vitest';
import { buildInventoryApp } from '../src/app.js';
import { InsufficientStockError, InventoryStore } from '../src/inventory-store.js';

const storeOptions = {
  reservationTtlMs: 60_000,
  restockIntervalMs: 30_000,
  limitedRestockUnits: 3,
  maxReservations: 1000,
};

describe('InventoryStore', () => {
  it('reserves stock and prices lines', () => {
    const store = new InventoryStore(storeOptions);
    const before = store.available('SKU-MOUSE-02');
    const reservation = store.reserve('r1', [
      { sku: 'SKU-MOUSE-02', quantity: 2 },
      { sku: 'SKU-MOUSE-02', quantity: 1 },
    ]);
    expect(reservation.lines).toEqual([{ sku: 'SKU-MOUSE-02', quantity: 3, unitPriceCents: 3400 }]);
    expect(reservation.totalCents).toBe(10_200);
    expect(store.available('SKU-MOUSE-02')).toBe(before - 3);
  });

  it('is idempotent on reservation id', () => {
    const store = new InventoryStore(storeOptions);
    const before = store.available('SKU-CABLE-06');
    store.reserve('r1', [{ sku: 'SKU-CABLE-06', quantity: 5 }]);
    store.reserve('r1', [{ sku: 'SKU-CABLE-06', quantity: 5 }]);
    expect(store.available('SKU-CABLE-06')).toBe(before - 5);
  });

  it('rejects insufficient stock without partially reserving', () => {
    const store = new InventoryStore(storeOptions);
    const cables = store.available('SKU-CABLE-06');
    expect(() =>
      store.reserve('r1', [
        { sku: 'SKU-CABLE-06', quantity: 1 },
        { sku: 'SKU-LIMITED-CONSOLE-10', quantity: 99 },
      ]),
    ).toThrow(InsufficientStockError);
    expect(store.available('SKU-CABLE-06')).toBe(cables);
  });

  it('returns stock on release and on expiry', () => {
    let now = 0;
    const store = new InventoryStore({ ...storeOptions, now: () => now });
    const initial = store.available('SKU-LIMITED-GPU-09');
    store.reserve('a', [{ sku: 'SKU-LIMITED-GPU-09', quantity: 2 }]);
    store.release('a');
    expect(store.available('SKU-LIMITED-GPU-09')).toBe(initial);

    store.reserve('b', [{ sku: 'SKU-LIMITED-GPU-09', quantity: 4 }]);
    now = 60_000;
    expect(store.getReservation('b')?.status).toBe('expired');
    expect(store.available('SKU-LIMITED-GPU-09')).toBe(initial);
  });

  it('restocks limited items gradually', () => {
    let now = 0;
    const store = new InventoryStore({
      ...storeOptions,
      reservationTtlMs: 10_000_000,
      now: () => now,
    });
    const initial = store.available('SKU-LIMITED-CONSOLE-10');
    store.reserve('x', [{ sku: 'SKU-LIMITED-CONSOLE-10', quantity: initial }]);
    store.commit('x');
    now = 30_000;
    expect(store.available('SKU-LIMITED-CONSOLE-10')).toBe(3);
  });
});

describe('inventory HTTP API', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => close?.());

  const build = (shortageRate = 0) => {
    const { service } = buildInventoryApp({
      service: { version: 't', environment: 'test', logLevel: 'silent' },
      store: storeOptions,
      dbLatencyMs: 0,
      dbLatencyJitterMs: 0,
      shortageRate,
      random: () => 0.01,
    });
    close = () => service.app.close();
    return service.app;
  };

  it('creates, commits and re-reads a reservation', async () => {
    const app = build();
    const payload = { reservationId: 'order-1', items: [{ sku: 'SKU-DOCK-05', quantity: 1 }] };
    const created = await app.inject({ method: 'POST', url: '/inventory/reservations', payload });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ totalCents: 21_900, status: 'held' });

    const retry = await app.inject({ method: 'POST', url: '/inventory/reservations', payload });
    expect(retry.statusCode).toBe(200);

    const commit = await app.inject({
      method: 'POST',
      url: '/inventory/reservations/order-1/commit',
    });
    expect(commit.json()).toMatchObject({ status: 'committed' });
  });

  it('maps shortages to 409 and unknown SKUs to 422', async () => {
    const app = build();
    const shortage = await app.inject({
      method: 'POST',
      url: '/inventory/reservations',
      payload: { reservationId: 'o2', items: [{ sku: 'SKU-LIMITED-GPU-09', quantity: 100 }] },
    });
    expect(shortage.statusCode).toBe(409);
    const unknown = await app.inject({
      method: 'POST',
      url: '/inventory/reservations',
      payload: { reservationId: 'o3', items: [{ sku: 'NOPE', quantity: 1 }] },
    });
    expect(unknown.statusCode).toBe(422);
  });

  it('simulates random shortages when configured', async () => {
    const app = build(0.5);
    const res = await app.inject({
      method: 'POST',
      url: '/inventory/reservations',
      payload: { reservationId: 'o4', items: [{ sku: 'SKU-CABLE-06', quantity: 1 }] },
    });
    expect(res.statusCode).toBe(409);
  });

  it('validates the request body', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/inventory/reservations',
      payload: { items: [] },
    });
    expect(res.statusCode).toBe(400);
  });
});
