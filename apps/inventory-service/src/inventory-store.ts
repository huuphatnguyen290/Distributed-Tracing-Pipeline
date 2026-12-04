import { CATALOG, CATALOG_BY_SKU } from './catalog.js';

export interface ReservationLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

export interface Reservation {
  reservationId: string;
  lines: ReservationLine[];
  totalCents: number;
  status: 'held' | 'committed' | 'released' | 'expired';
  createdAt: number;
  expiresAt: number;
}

export class UnknownSkuError extends Error {
  constructor(readonly sku: string) {
    super(`unknown sku ${sku}`);
  }
}

export class InsufficientStockError extends Error {
  constructor(
    readonly sku: string,
    readonly requested: number,
    readonly available: number,
  ) {
    super(`insufficient stock for ${sku}: requested ${requested}, available ${available}`);
  }
}

export interface InventoryStoreOptions {
  reservationTtlMs: number;
  /** Non-limited SKUs are topped back up to their initial stock on this interval. */
  restockIntervalMs: number;
  /** Limited SKUs regain this many units per restock interval. */
  limitedRestockUnits: number;
  maxReservations: number;
  now?: () => number;
}

/**
 * In-memory stock ledger. Reservations hold stock until committed, released or
 * expired, and are idempotent on reservationId so retried requests never
 * reserve twice.
 */
export class InventoryStore {
  private readonly stock = new Map<string, number>();
  private readonly reservations = new Map<string, Reservation>();
  private lastRestock: number;
  private readonly now: () => number;

  constructor(private readonly options: InventoryStoreOptions) {
    this.now = options.now ?? Date.now;
    for (const item of CATALOG) this.stock.set(item.sku, item.initialStock);
    this.lastRestock = this.now();
  }

  available(sku: string): number {
    this.housekeeping();
    if (!CATALOG_BY_SKU.has(sku)) throw new UnknownSkuError(sku);
    return this.stock.get(sku) ?? 0;
  }

  getReservation(reservationId: string): Reservation | undefined {
    this.housekeeping();
    return this.reservations.get(reservationId);
  }

  reserve(
    reservationId: string,
    items: ReadonlyArray<{ sku: string; quantity: number }>,
  ): Reservation {
    this.housekeeping();
    const existing = this.reservations.get(reservationId);
    if (existing && existing.status !== 'released' && existing.status !== 'expired')
      return existing;

    // Merge duplicate SKUs, then validate everything before mutating stock.
    const wanted = new Map<string, number>();
    for (const { sku, quantity } of items) wanted.set(sku, (wanted.get(sku) ?? 0) + quantity);
    for (const [sku, quantity] of wanted) {
      if (!CATALOG_BY_SKU.has(sku)) throw new UnknownSkuError(sku);
      const available = this.stock.get(sku) ?? 0;
      if (available < quantity) throw new InsufficientStockError(sku, quantity, available);
    }

    const lines: ReservationLine[] = [];
    for (const [sku, quantity] of wanted) {
      this.stock.set(sku, (this.stock.get(sku) ?? 0) - quantity);
      lines.push({ sku, quantity, unitPriceCents: CATALOG_BY_SKU.get(sku)!.unitPriceCents });
    }
    const createdAt = this.now();
    const reservation: Reservation = {
      reservationId,
      lines,
      totalCents: lines.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0),
      status: 'held',
      createdAt,
      expiresAt: createdAt + this.options.reservationTtlMs,
    };
    this.reservations.set(reservationId, reservation);
    this.evictOldReservations();
    return reservation;
  }

  commit(reservationId: string): Reservation | undefined {
    const reservation = this.getReservation(reservationId);
    if (!reservation) return undefined;
    if (reservation.status === 'held') reservation.status = 'committed';
    return reservation;
  }

  release(reservationId: string): Reservation | undefined {
    const reservation = this.getReservation(reservationId);
    if (!reservation) return undefined;
    if (reservation.status === 'held') this.returnStock(reservation, 'released');
    return reservation;
  }

  private returnStock(reservation: Reservation, status: 'released' | 'expired'): void {
    for (const line of reservation.lines) {
      this.stock.set(line.sku, (this.stock.get(line.sku) ?? 0) + line.quantity);
    }
    reservation.status = status;
  }

  private housekeeping(): void {
    const now = this.now();
    for (const reservation of this.reservations.values()) {
      if (reservation.status === 'held' && reservation.expiresAt <= now)
        this.returnStock(reservation, 'expired');
    }
    const intervals = Math.floor((now - this.lastRestock) / this.options.restockIntervalMs);
    if (intervals <= 0) return;
    this.lastRestock += intervals * this.options.restockIntervalMs;
    for (const item of CATALOG) {
      const current = this.stock.get(item.sku) ?? 0;
      const next = item.limited
        ? Math.min(item.initialStock, current + intervals * this.options.limitedRestockUnits)
        : item.initialStock;
      this.stock.set(item.sku, Math.max(current, next));
    }
  }

  /** Bound memory: drop the oldest finished reservations first. */
  private evictOldReservations(): void {
    if (this.reservations.size <= this.options.maxReservations) return;
    for (const [id, reservation] of this.reservations) {
      if (this.reservations.size <= this.options.maxReservations) break;
      if (reservation.status !== 'held') this.reservations.delete(id);
    }
  }
}
