import { randomUUID } from 'node:crypto';
import { createSeededRandom, pickWeighted, randomInt } from '@tracepulse/shared';
import { HttpError } from './openapi.js';

/**
 * Demo traffic spike: checkout requests against the gateway at a fixed rate
 * for a bounded time. One run at a time, with hard caps on rate and duration,
 * so the dashboard button cannot turn into a load test by accident.
 */
export const TRAFFIC_LIMITS = { maxRps: 50, maxDurationSeconds: 600, maxInFlight: 200 } as const;

const SKUS = [
  { value: 'SKU-KEYBOARD-01', weight: 4 },
  { value: 'SKU-MOUSE-02', weight: 4 },
  { value: 'SKU-MONITOR-03', weight: 2 },
  { value: 'SKU-HEADSET-04', weight: 2 },
  { value: 'SKU-DOCK-05', weight: 1 },
];

export interface TrafficRun {
  id: string;
  rps: number;
  durationSeconds: number;
  seed: number;
  startedAt: string;
  endsAt: string;
  stoppedAt: string | null;
  sent: number;
  /** Responses by HTTP status, plus `network` for requests that got no response. */
  responses: Record<string, number>;
  /** Requests skipped because too many were still in flight. */
  skipped: number;
}

export type Send = (body: unknown) => Promise<number>;

export function gatewaySender(gatewayUrl: string): Send {
  return async (body) => {
    const response = await fetch(`${gatewayUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.status;
  };
}

export class TrafficGenerator {
  private current: TrafficRun | null = null;
  private timer: NodeJS.Timeout | undefined;
  private inFlight = 0;

  constructor(
    private readonly send: Send,
    private readonly clock: () => number = Date.now,
  ) {}

  status(): TrafficRun | null {
    return this.current && { ...this.current, responses: { ...this.current.responses } };
  }

  running(): boolean {
    return this.current !== null && this.current.stoppedAt === null;
  }

  start(options: { rps: number; durationSeconds: number; seed?: number }): TrafficRun {
    if (this.running()) throw new HttpError(409, 'a traffic run is already active; stop it first');
    const now = this.clock();
    const seed = options.seed ?? randomInt(1, 2 ** 31 - 1, Math.random);
    const random = createSeededRandom(seed);
    const run: TrafficRun = {
      id: randomUUID(),
      rps: options.rps,
      durationSeconds: options.durationSeconds,
      seed,
      startedAt: new Date(now).toISOString(),
      endsAt: new Date(now + options.durationSeconds * 1000).toISOString(),
      stoppedAt: null,
      sent: 0,
      responses: {},
      skipped: 0,
    };
    this.current = run;
    const endAt = now + options.durationSeconds * 1000;
    this.timer = setInterval(() => {
      if (this.clock() >= endAt) return this.stop();
      if (this.inFlight >= TRAFFIC_LIMITS.maxInFlight) {
        run.skipped++;
        return;
      }
      const body = {
        customerId: `cus_demo${randomInt(1, 500, random)}`,
        items: [{ sku: pickWeighted(SKUS, random), quantity: randomInt(1, 3, random) }],
        currency: 'USD',
        paymentToken: 'tok_visa',
      };
      run.sent++;
      this.inFlight++;
      this.send(body)
        .then((status) => {
          run.responses[status] = (run.responses[status] ?? 0) + 1;
        })
        .catch(() => {
          run.responses.network = (run.responses.network ?? 0) + 1;
        })
        .finally(() => {
          this.inFlight--;
        });
    }, 1000 / options.rps);
    this.timer.unref();
    return this.status()!;
  }

  stop(): TrafficRun | null {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.current && this.current.stoppedAt === null) {
      this.current.stoppedAt = new Date(this.clock()).toISOString();
    }
    return this.status();
  }
}
