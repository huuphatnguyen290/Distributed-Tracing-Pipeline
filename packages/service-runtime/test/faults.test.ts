import { describe, expect, it } from 'vitest';
import { FaultRegistry } from '../src/faults.js';

const fixedRandom = (value: number) => () => value;

describe('FaultRegistry', () => {
  it('returns none when no fault applies', () => {
    expect(new FaultRegistry().decide('/orders')).toEqual({ action: 'none', delayMs: 0 });
  });

  it('accumulates latency faults', () => {
    const registry = new FaultRegistry(fixedRandom(0.5));
    registry.add({ kind: 'latency', latencyMs: 100 });
    registry.add({ kind: 'latency', latencyMs: 50 });
    const decision = registry.decide('/orders');
    expect(decision.action).toBe('delay');
    expect(decision.delayMs).toBe(150);
  });

  it('honours probability', () => {
    const registry = new FaultRegistry(fixedRandom(0.6));
    registry.add({ kind: 'error', probability: 0.5 });
    expect(registry.decide('/x').action).toBe('none');
    const registry2 = new FaultRegistry(fixedRandom(0.4));
    registry2.add({ kind: 'error', probability: 0.5, statusCode: 500 });
    expect(registry2.decide('/x')).toMatchObject({ action: 'fail', statusCode: 500 });
  });

  it('prefers unavailable over error and keeps added latency', () => {
    const registry = new FaultRegistry(fixedRandom(0));
    registry.add({ kind: 'error' });
    registry.add({ kind: 'latency', latencyMs: 20 });
    registry.add({ kind: 'unavailable' });
    expect(registry.decide('/x')).toMatchObject({ action: 'fail', statusCode: 503, delayMs: 20 });
  });

  it('scopes faults by route prefix', () => {
    const registry = new FaultRegistry(fixedRandom(0));
    registry.add({ kind: 'error', routePrefix: '/payments' });
    expect(registry.decide('/inventory/reserve').action).toBe('none');
    expect(registry.decide('/payments/authorize').action).toBe('fail');
  });

  it('expires faults after their duration', () => {
    let now = 1_000_000;
    const registry = new FaultRegistry(fixedRandom(0), () => now);
    registry.add({ kind: 'unavailable', durationSeconds: 10 });
    expect(registry.list()).toHaveLength(1);
    now += 10_000;
    expect(registry.list()).toHaveLength(0);
  });

  it('rejects latency faults without latencyMs', () => {
    expect(() => new FaultRegistry().add({ kind: 'latency' })).toThrow(/latencyMs/);
  });
});
