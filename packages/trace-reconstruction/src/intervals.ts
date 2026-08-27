/** Half-open [start, end) intervals in nanoseconds relative to the trace start. */
export interface Interval {
  start: number;
  end: number;
}

/** Merge overlapping intervals, after clipping them to `bounds`. */
export function mergeIntervals(intervals: Interval[], bounds?: Interval): Interval[] {
  const clipped = intervals
    .map((i) =>
      bounds ? { start: Math.max(i.start, bounds.start), end: Math.min(i.end, bounds.end) } : i,
    )
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const interval of clipped) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else merged.push({ ...interval });
  }
  return merged;
}

export function coveredLength(intervals: Interval[]): number {
  return intervals.reduce((total, i) => total + (i.end - i.start), 0);
}

/**
 * Time inside `span` not covered by any child. Children may run concurrently,
 * so their union is subtracted, never the plain sum of their durations.
 */
export function exclusiveTime(span: Interval, children: Interval[]): number {
  const length = span.end - span.start;
  return Math.max(0, length - coveredLength(mergeIntervals(children, span)));
}
