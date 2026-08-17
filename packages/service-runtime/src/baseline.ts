import { z } from 'zod';
import type { FaultRegistry } from './faults.js';

/**
 * Steady-state behaviour configured at startup (as opposed to faults injected
 * at runtime). Implemented as labelled faults so they show up in the admin API.
 */
export const baselineEnvSchema = z.object({
  BASELINE_LATENCY_MS: z.coerce.number().int().min(0).default(0),
  BASELINE_LATENCY_JITTER_MS: z.coerce.number().int().min(0).default(0),
  BASELINE_ERROR_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type BaselineEnv = z.infer<typeof baselineEnvSchema>;

export function applyBaseline(faults: FaultRegistry, env: BaselineEnv, routePrefix?: string): void {
  if (env.BASELINE_LATENCY_MS > 0) {
    faults.add({
      kind: 'latency',
      latencyMs: env.BASELINE_LATENCY_MS,
      jitterMs: Math.min(env.BASELINE_LATENCY_JITTER_MS, 10_000),
      label: 'baseline latency',
      ...(routePrefix && { routePrefix }),
    });
  }
  if (env.BASELINE_ERROR_RATE > 0) {
    faults.add({
      kind: 'error',
      probability: env.BASELINE_ERROR_RATE,
      statusCode: 500,
      label: 'baseline error rate',
      ...(routePrefix && { routePrefix }),
    });
  }
}
