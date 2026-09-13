import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createSeededRandom, pickWeighted, randomInt } from '@tracepulse/shared';

const skus = [
  { value: 'SKU-KEYBOARD-01', weight: 4 },
  { value: 'SKU-MOUSE-02', weight: 4 },
  { value: 'SKU-MONITOR-03', weight: 2 },
  { value: 'SKU-HEADSET-04', weight: 2 },
  { value: 'SKU-DOCK-05', weight: 1 },
];

export function checkoutBody(seed: number, sequence: number) {
  const random = createSeededRandom(seed ^ Math.imul(sequence, 0x9e3779b1));
  return {
    customerId: `cus_load${randomInt(1, 500, random)}`,
    items: [{ sku: pickWeighted(skus, random), quantity: randomInt(1, 3, random) }],
    currency: 'USD',
    paymentToken: 'tok_visa',
  };
}

export type Profile = 'constant' | 'ramp' | 'burst';

export function schedule(profile: Profile, base: number, peak: number, fraction: number): number {
  if (profile === 'ramp') return base + (peak - base) * fraction;
  if (profile === 'burst') return fraction % 1 >= 0.8 ? peak : base;
  return base;
}

export const runPrefix = () => randomBytes(8).toString('hex');

export function traceId(prefix: string, sequence: number): string {
  return prefix + sequence.toString(16).padStart(16, '0');
}

export interface LoadOptions {
  profile: Profile;
  rate: number;
  peakRate: number;
  seconds: number;
  concurrency: number;
}

export interface Observation {
  traceId: string;
  at: string;
  elapsedMs: number;
  status: number | null;
  rejectedSpans?: number;
}

export interface LoadResult {
  sent: number;
  skipped: number;
  responses: Record<string, number>;
  trafficSeconds: number;
}

/** Open-loop traffic with bounded concurrency and a monotonic clock. */
export async function runLoad(
  options: LoadOptions,
  prefix: string,
  send: (id: string, sequence: number) => Promise<Pick<Observation, 'status' | 'rejectedSpans'>>,
  observe: (value: Observation) => void,
): Promise<LoadResult> {
  const result: LoadResult = { sent: 0, skipped: 0, responses: {}, trafficSeconds: 0 };
  const active = new Set<Promise<void>>();
  const start = performance.now();
  const duration = options.seconds * 1000;
  let next = start;
  let sequence = 0;
  let observationError: unknown;
  while (next < start + duration && !observationError) {
    const remaining = next - performance.now();
    if (remaining > 0) await delay(remaining);
    const now = performance.now();
    const elapsed = now - start;
    if (elapsed >= duration) break;
    const rate = schedule(options.profile, options.rate, options.peakRate, elapsed / duration);
    const interval = 1000 / rate;
    const slots = 1 + Math.max(0, Math.floor((now - next) / interval));
    next += slots * interval;
    const available = Math.max(0, options.concurrency - active.size);
    // Group sub-millisecond slots from the same timer tick at high rates.
    const dispatch = interval < 1 ? Math.min(slots, available) : Math.min(1, available);
    result.skipped += slots - dispatch;
    for (let slot = 0; slot < dispatch; slot++) {
      const id = traceId(prefix, ++sequence);
      const at = new Date().toISOString();
      result.sent++;
      const pending = send(id, sequence)
        .catch(() => ({ status: null }))
        .then((response) => {
          const status = response.status ?? 'network';
          result.responses[status] = (result.responses[status] ?? 0) + 1;
          observe({ traceId: id, at, elapsedMs: performance.now() - now, ...response });
        })
        .catch((error: unknown) => {
          observationError = error;
        })
        .finally(() => active.delete(pending));
      active.add(pending);
    }
  }
  const remaining = start + duration - performance.now();
  if (remaining > 0 && !observationError) await delay(remaining);
  result.trafficSeconds = (performance.now() - start) / 1000;
  await Promise.all(active);
  if (observationError) throw observationError;
  return result;
}

export function businessSender(baseUrl: string, seed: number, samplingRate: number) {
  return async (id: string, sequence: number) => {
    const sample = createSeededRandom(seed ^ Math.imul(sequence, 0x85ebca6b))() < samplingRate;
    const response = await fetch(new URL('/api/checkout', baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-channel': 'loadgen',
        traceparent: `00-${id}-ffffffffffffffff-${sample ? '01' : '00'}`,
      },
      body: JSON.stringify(checkoutBody(seed, sequence)),
      signal: AbortSignal.timeout(10_000),
    });
    await response.arrayBuffer();
    return { status: response.status };
  };
}
