import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrafficGenerator } from '../src/traffic.js';
import { HttpError } from '../src/openapi.js';

afterEach(() => vi.useRealTimers());

describe('TrafficGenerator', () => {
  it('sends at the requested rate and stops on its own', async () => {
    vi.useFakeTimers();
    const bodies: unknown[] = [];
    const traffic = new TrafficGenerator(async (body) => {
      bodies.push(body);
      return bodies.length % 5 === 0 ? 503 : 201;
    });
    traffic.start({ rps: 10, durationSeconds: 2, seed: 7 });
    await vi.advanceTimersByTimeAsync(2500);
    const run = traffic.status()!;
    expect(traffic.running()).toBe(false);
    expect(run.stoppedAt).not.toBeNull();
    expect(run.sent).toBeGreaterThanOrEqual(19);
    expect(run.sent).toBeLessThanOrEqual(20);
    expect((run.responses['201'] ?? 0) + (run.responses['503'] ?? 0)).toBe(run.sent);
  });

  it('is reproducible for a seed', async () => {
    vi.useFakeTimers();
    const collect = async () => {
      const bodies: unknown[] = [];
      const traffic = new TrafficGenerator(async (body) => {
        bodies.push(body);
        return 201;
      });
      traffic.start({ rps: 20, durationSeconds: 1, seed: 42 });
      await vi.advanceTimersByTimeAsync(1100);
      return bodies;
    };
    expect(await collect()).toEqual(await collect());
  });

  it('refuses a second concurrent run and counts network failures', async () => {
    vi.useFakeTimers();
    const traffic = new TrafficGenerator(async () => {
      throw new Error('ECONNREFUSED');
    });
    traffic.start({ rps: 5, durationSeconds: 60 });
    expect(() => traffic.start({ rps: 5, durationSeconds: 60 })).toThrow(HttpError);
    await vi.advanceTimersByTimeAsync(1000);
    const run = traffic.stop()!;
    expect(run.responses.network).toBe(run.sent);
    expect(traffic.running()).toBe(false);
  });
});
