/**
 * Per-partition offset bookkeeping for concurrent batch processing.
 *
 * Records from one partition can be spread across several in-flight batches
 * that complete out of order. Kafka only stores one committed offset per
 * partition, meaning "everything before this offset is done", so we may only
 * advance it across a contiguous run of completed offsets. A later batch
 * finishing first never causes an earlier, still-pending record to be skipped.
 */
export interface PartitionKey {
  topic: string;
  partition: number;
}

export interface CommitPoint extends PartitionKey {
  /** Next offset to consume (last completed offset + 1), Kafka's convention. */
  offset: bigint;
  leaderEpoch: number;
}

class PartitionState {
  /** Offsets received but not yet committed, ascending. */
  readonly pending: bigint[] = [];
  readonly done = new Set<bigint>();
  /** Highest offset ever accepted, to reject redelivered duplicates. */
  highest = -1n;
  /** Next offset we have committed (or will commit). */
  committed: bigint | undefined;
  leaderEpoch = -1;
}

export const partitionId = (topic: string, partition: number) => `${topic}#${partition}`;

export class OffsetTracker {
  private readonly partitions = new Map<string, PartitionState>();

  /**
   * Register a record. Returns false when the offset was already seen in this
   * assignment (a refetch after a rebalance or seek), so the caller can skip it.
   */
  track(topic: string, partition: number, offset: bigint, leaderEpoch: number): boolean {
    const state = this.state(topic, partition);
    if (offset <= state.highest) return false;
    state.highest = offset;
    state.leaderEpoch = Math.max(state.leaderEpoch, leaderEpoch);
    state.pending.push(offset);
    return true;
  }

  complete(topic: string, partition: number, offsets: Iterable<bigint>): void {
    const state = this.partitions.get(partitionId(topic, partition));
    if (!state) return; // partition was revoked meanwhile
    for (const offset of offsets) state.done.add(offset);
  }

  /** Advance every partition's watermark and return the commits that are now safe. */
  collectCommits(): CommitPoint[] {
    const commits: CommitPoint[] = [];
    for (const [id, state] of this.partitions) {
      let advanced: bigint | undefined;
      while (state.pending.length > 0 && state.done.has(state.pending[0]!)) {
        const offset = state.pending.shift()!;
        state.done.delete(offset);
        advanced = offset;
      }
      if (advanced !== undefined) {
        state.committed = advanced + 1n;
        const [topic, partition] = splitId(id);
        commits.push({ topic, partition, offset: state.committed, leaderEpoch: state.leaderEpoch });
      }
    }
    return commits;
  }

  /** Forget partitions that are no longer assigned to this consumer. */
  retainOnly(assigned: ReadonlySet<string>): string[] {
    const dropped: string[] = [];
    for (const id of this.partitions.keys()) {
      if (!assigned.has(id)) {
        this.partitions.delete(id);
        dropped.push(id);
      }
    }
    return dropped;
  }

  pendingCount(): number {
    let total = 0;
    for (const state of this.partitions.values()) total += state.pending.length;
    return total;
  }

  snapshot(): Array<PartitionKey & { pending: number; committed: string | null }> {
    return [...this.partitions.entries()].map(([id, s]) => {
      const [topic, partition] = splitId(id);
      return {
        topic,
        partition,
        pending: s.pending.length,
        committed: s.committed?.toString() ?? null,
      };
    });
  }

  private state(topic: string, partition: number): PartitionState {
    const id = partitionId(topic, partition);
    let state = this.partitions.get(id);
    if (!state) {
      state = new PartitionState();
      this.partitions.set(id, state);
    }
    return state;
  }
}

function splitId(id: string): [string, number] {
  const at = id.lastIndexOf('#');
  return [id.slice(0, at), Number(id.slice(at + 1))];
}
