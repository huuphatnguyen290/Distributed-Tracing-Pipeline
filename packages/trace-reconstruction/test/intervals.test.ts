import { describe, expect, it } from 'vitest';
import { exclusiveTime, mergeIntervals } from '../src/intervals.js';

describe('interval helpers', () => {
  it('merges overlapping and touching intervals', () => {
    expect(
      mergeIntervals([
        { start: 5, end: 8 },
        { start: 0, end: 3 },
        { start: 2, end: 4 },
        { start: 8, end: 9 },
      ]),
    ).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
    ]);
  });

  it('subtracts the union of concurrent children, not the sum', () => {
    // Two 60-unit children that run in parallel inside a 100-unit span.
    const children = [
      { start: 10, end: 70 },
      { start: 20, end: 80 },
    ];
    expect(exclusiveTime({ start: 0, end: 100 }, children)).toBe(30);
  });

  it('clips children that extend beyond the parent', () => {
    expect(exclusiveTime({ start: 0, end: 100 }, [{ start: 90, end: 150 }])).toBe(90);
    expect(exclusiveTime({ start: 0, end: 10 }, [{ start: -5, end: 20 }])).toBe(0);
  });
});
