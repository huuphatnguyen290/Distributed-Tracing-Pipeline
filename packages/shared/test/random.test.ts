import { describe, expect, it } from 'vitest';
import { createSeededRandom, pickWeighted } from '../src/random.js';

describe('createSeededRandom', () => {
  it('is deterministic for a given seed', () => {
    const a = createSeededRandom(42);
    const b = createSeededRandom(42);
    const seqA = Array.from({ length: 5 }, a);
    const seqB = Array.from({ length: 5 }, b);
    expect(seqA).toEqual(seqB);
    expect(seqA.every((n) => n >= 0 && n < 1)).toBe(true);
  });

  it('differs between seeds', () => {
    expect(createSeededRandom(1)()).not.toBe(createSeededRandom(2)());
  });
});

describe('pickWeighted', () => {
  it('respects weights roughly', () => {
    const random = createSeededRandom(7);
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 10_000; i++) {
      counts[
        pickWeighted(
          [
            { value: 'a' as const, weight: 9 },
            { value: 'b' as const, weight: 1 },
          ],
          random,
        )
      ]++;
    }
    expect(counts.a / 10_000).toBeGreaterThan(0.85);
    expect(counts.a / 10_000).toBeLessThan(0.95);
  });
});
