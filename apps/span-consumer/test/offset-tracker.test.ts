import { describe, expect, it } from 'vitest';
import { OffsetTracker, partitionId } from '../src/offset-tracker.js';

const T = 'telemetry.traces.raw';

describe('OffsetTracker', () => {
  it('commits the next offset after a contiguous completed run', () => {
    const tracker = new OffsetTracker();
    for (const o of [10n, 11n, 12n]) tracker.track(T, 0, o, 3);
    tracker.complete(T, 0, [10n, 11n]);
    expect(tracker.collectCommits()).toEqual([
      { topic: T, partition: 0, offset: 12n, leaderEpoch: 3 },
    ]);
  });

  it('never commits past a pending earlier offset', () => {
    const tracker = new OffsetTracker();
    for (const o of [0n, 1n, 2n, 3n]) tracker.track(T, 0, o, 0);
    // A later batch (2, 3) finishes before the earlier one (0, 1).
    tracker.complete(T, 0, [2n, 3n]);
    expect(tracker.collectCommits()).toEqual([]);
    tracker.complete(T, 0, [0n]);
    expect(tracker.collectCommits()).toEqual([
      { topic: T, partition: 0, offset: 1n, leaderEpoch: 0 },
    ]);
    tracker.complete(T, 0, [1n]);
    expect(tracker.collectCommits()).toEqual([
      { topic: T, partition: 0, offset: 4n, leaderEpoch: 0 },
    ]);
  });

  it('tracks partitions independently', () => {
    const tracker = new OffsetTracker();
    tracker.track(T, 0, 5n, 0);
    tracker.track(T, 1, 7n, 0);
    tracker.complete(T, 1, [7n]);
    expect(tracker.collectCommits()).toEqual([
      { topic: T, partition: 1, offset: 8n, leaderEpoch: 0 },
    ]);
  });

  it('rejects offsets already seen (redelivery within an assignment)', () => {
    const tracker = new OffsetTracker();
    expect(tracker.track(T, 0, 1n, 0)).toBe(true);
    expect(tracker.track(T, 0, 1n, 0)).toBe(false);
    expect(tracker.track(T, 0, 0n, 0)).toBe(false);
    expect(tracker.pendingCount()).toBe(1);
  });

  it('drops state for revoked partitions and ignores their late completions', () => {
    const tracker = new OffsetTracker();
    tracker.track(T, 0, 1n, 0);
    tracker.track(T, 1, 1n, 0);
    expect(tracker.retainOnly(new Set([partitionId(T, 1)]))).toEqual([partitionId(T, 0)]);
    tracker.complete(T, 0, [1n]);
    tracker.complete(T, 1, [1n]);
    expect(tracker.collectCommits()).toEqual([
      { topic: T, partition: 1, offset: 2n, leaderEpoch: 0 },
    ]);
  });

  it('handles gaps from compaction or aborted transactions', () => {
    const tracker = new OffsetTracker();
    tracker.track(T, 0, 100n, 0);
    tracker.track(T, 0, 105n, 0);
    tracker.complete(T, 0, [100n, 105n]);
    expect(tracker.collectCommits()[0]?.offset).toBe(106n);
  });
});
