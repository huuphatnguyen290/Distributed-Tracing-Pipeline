import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * Fault injection for the demo services. Faults only ever apply to business
 * routes: health, readiness, metrics and admin routes are never affected, so
 * an operator can always inspect and clear an injected fault.
 */
export const faultInputSchema = z
  .object({
    kind: z.enum(['latency', 'error', 'timeout', 'unavailable']),
    /** Probability that a matching request is affected. */
    probability: z.number().min(0).max(1).default(1),
    /** Extra delay for `latency`, or how long a `timeout` fault holds the request. */
    latencyMs: z.number().int().min(0).max(120_000).optional(),
    jitterMs: z.number().int().min(0).max(10_000).default(0),
    /** Status returned by `error` faults. */
    statusCode: z.number().int().min(500).max(599).default(503),
    /** Only requests whose path starts with this prefix are affected. */
    routePrefix: z.string().startsWith('/').optional(),
    /** Fault removes itself after this many seconds. */
    durationSeconds: z.number().int().min(1).max(86_400).optional(),
    label: z.string().max(120).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'latency' && value.latencyMs === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'latency faults require latencyMs',
        path: ['latencyMs'],
      });
    }
  });

export type FaultInput = z.input<typeof faultInputSchema>;

export interface Fault {
  id: string;
  kind: 'latency' | 'error' | 'timeout' | 'unavailable';
  probability: number;
  latencyMs?: number;
  jitterMs: number;
  statusCode: number;
  routePrefix?: string;
  label?: string;
  createdAt: string;
  expiresAt?: string;
}

export type FaultDecision =
  | { action: 'none'; delayMs: number }
  | { action: 'delay'; delayMs: number; faultIds: string[] }
  | { action: 'fail'; delayMs: number; statusCode: number; faultId: string; reason: string }
  | { action: 'hang'; delayMs: number; faultId: string };

const DEFAULT_TIMEOUT_HOLD_MS = 30_000;

export class FaultRegistry {
  private readonly faults = new Map<string, Fault>();

  constructor(
    private readonly random: () => number = Math.random,
    private readonly now: () => number = Date.now,
  ) {}

  add(input: FaultInput): Fault {
    const parsed = faultInputSchema.parse(input);
    const createdAt = this.now();
    const fault: Fault = {
      id: randomUUID(),
      kind: parsed.kind,
      probability: parsed.probability,
      jitterMs: parsed.jitterMs,
      statusCode: parsed.statusCode,
      createdAt: new Date(createdAt).toISOString(),
      ...(parsed.latencyMs !== undefined && { latencyMs: parsed.latencyMs }),
      ...(parsed.routePrefix !== undefined && { routePrefix: parsed.routePrefix }),
      ...(parsed.label !== undefined && { label: parsed.label }),
      ...(parsed.durationSeconds !== undefined && {
        expiresAt: new Date(createdAt + parsed.durationSeconds * 1000).toISOString(),
      }),
    };
    this.faults.set(fault.id, fault);
    return fault;
  }

  remove(id: string): boolean {
    return this.faults.delete(id);
  }

  clear(): number {
    const count = this.faults.size;
    this.faults.clear();
    return count;
  }

  list(): Fault[] {
    this.expire();
    return [...this.faults.values()];
  }

  /**
   * Decide what happens to one request. Latency faults accumulate; the first
   * failing fault (unavailable > timeout > error) wins.
   */
  decide(path: string): FaultDecision {
    let delayMs = 0;
    const delayIds: string[] = [];
    let failure: FaultDecision | undefined;

    for (const fault of this.list()) {
      if (fault.routePrefix && !path.startsWith(fault.routePrefix)) continue;
      if (this.random() >= fault.probability) continue;

      switch (fault.kind) {
        case 'latency': {
          const jitter = fault.jitterMs ? Math.round((this.random() * 2 - 1) * fault.jitterMs) : 0;
          delayMs += Math.max(0, (fault.latencyMs ?? 0) + jitter);
          delayIds.push(fault.id);
          break;
        }
        case 'unavailable':
          failure = {
            action: 'fail',
            delayMs: 0,
            statusCode: 503,
            faultId: fault.id,
            reason: 'service unavailable (injected)',
          };
          break;
        case 'timeout':
          if (failure?.action !== 'fail' || failure.statusCode !== 503) {
            failure = {
              action: 'hang',
              delayMs: fault.latencyMs ?? DEFAULT_TIMEOUT_HOLD_MS,
              faultId: fault.id,
            };
          }
          break;
        case 'error':
          if (!failure) {
            failure = {
              action: 'fail',
              delayMs: 0,
              statusCode: fault.statusCode,
              faultId: fault.id,
              reason: 'internal error (injected)',
            };
          }
          break;
      }
    }

    if (failure) return { ...failure, delayMs: failure.delayMs + delayMs } as FaultDecision;
    if (delayIds.length > 0) return { action: 'delay', delayMs, faultIds: delayIds };
    return { action: 'none', delayMs: 0 };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, fault] of this.faults) {
      if (fault.expiresAt && Date.parse(fault.expiresAt) <= now) this.faults.delete(id);
    }
  }
}
