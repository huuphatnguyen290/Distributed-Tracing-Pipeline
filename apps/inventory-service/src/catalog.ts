/**
 * Deterministic product fixtures. Prices are integer cents to avoid floating
 * point money. "Limited" SKUs have low stock and restock slowly so shortages
 * appear naturally under load.
 */
export interface CatalogItem {
  sku: string;
  name: string;
  unitPriceCents: number;
  initialStock: number;
  limited: boolean;
}

export const CATALOG: readonly CatalogItem[] = [
  {
    sku: 'SKU-KEYBOARD-01',
    name: 'Mechanical keyboard',
    unitPriceCents: 8900,
    initialStock: 5000,
    limited: false,
  },
  {
    sku: 'SKU-MOUSE-02',
    name: 'Wireless mouse',
    unitPriceCents: 3400,
    initialStock: 8000,
    limited: false,
  },
  {
    sku: 'SKU-MONITOR-03',
    name: '27" monitor',
    unitPriceCents: 32900,
    initialStock: 2000,
    limited: false,
  },
  {
    sku: 'SKU-HEADSET-04',
    name: 'USB headset',
    unitPriceCents: 5900,
    initialStock: 4000,
    limited: false,
  },
  {
    sku: 'SKU-DOCK-05',
    name: 'Thunderbolt dock',
    unitPriceCents: 21900,
    initialStock: 1500,
    limited: false,
  },
  {
    sku: 'SKU-CABLE-06',
    name: 'USB-C cable',
    unitPriceCents: 1200,
    initialStock: 20000,
    limited: false,
  },
  {
    sku: 'SKU-WEBCAM-07',
    name: '4K webcam',
    unitPriceCents: 12900,
    initialStock: 2500,
    limited: false,
  },
  {
    sku: 'SKU-LAPTOP-STAND-08',
    name: 'Laptop stand',
    unitPriceCents: 4500,
    initialStock: 6000,
    limited: false,
  },
  {
    sku: 'SKU-LIMITED-GPU-09',
    name: 'Graphics card (limited)',
    unitPriceCents: 89900,
    initialStock: 25,
    limited: true,
  },
  {
    sku: 'SKU-LIMITED-CONSOLE-10',
    name: 'Game console (limited)',
    unitPriceCents: 49900,
    initialStock: 15,
    limited: true,
  },
];

export const CATALOG_BY_SKU: ReadonlyMap<string, CatalogItem> = new Map(
  CATALOG.map((item) => [item.sku, item]),
);
