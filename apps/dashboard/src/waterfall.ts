import type { TraceModel } from '@tracepulse/trace-reconstruction';

type Span = TraceModel['spans'][number];

/**
 * Waterfall rows for a reconstructed trace. The API already returns spans in
 * depth-first order with children sorted by start; this applies the viewer's
 * state (collapsed subtrees, service filter, zoom window) on top of it.
 */
export interface WaterfallRow {
  span: Span;
  /** Offsets as fractions of the visible window; may fall outside 0..1 when zoomed. */
  left: number;
  width: number;
  hasChildren: boolean;
  collapsed: boolean;
  /** Descendants hidden under this row while collapsed. */
  hiddenCount: number;
}

export interface ViewState {
  collapsed: ReadonlySet<string>;
  /** Show only spans of these services (and keep their ancestors for context). */
  services?: ReadonlySet<string>;
  /** Visible window in ms from the trace start. */
  window?: { startMs: number; endMs: number };
  errorsOnly?: boolean;
}

export function waterfallRows(trace: TraceModel, view: ViewState): WaterfallRow[] {
  const byId = new Map(trace.spans.map((s) => [s.spanId, s]));
  const startMs = view.window?.startMs ?? 0;
  const endMs =
    view.window?.endMs ??
    Math.max(trace.durationMs, ...trace.spans.map((s) => s.startOffsetMs + s.durationMs));
  const span = Math.max(endMs - startMs, 1e-6);

  // Spans that match the filters, plus their ancestors so the tree still reads.
  const filtering = (view.services && view.services.size > 0) || view.errorsOnly;
  const keep = new Set<string>();
  if (filtering) {
    for (const s of trace.spans) {
      const matches =
        (!view.services || view.services.size === 0 || view.services.has(s.service)) &&
        (!view.errorsOnly || s.status === 'ERROR');
      if (!matches) continue;
      let current: Span | undefined = s;
      while (current && !keep.has(current.spanId)) {
        keep.add(current.spanId);
        current = current.parentSpanId ? byId.get(current.parentSpanId) : undefined;
      }
    }
  }

  const descendants = (id: string): number => {
    const s = byId.get(id);
    return s ? s.childIds.reduce((n, c) => n + 1 + descendants(c), 0) : 0;
  };

  const rows: WaterfallRow[] = [];
  let skipDepth: number | null = null;
  for (const s of trace.spans) {
    if (skipDepth !== null) {
      if (s.depth > skipDepth) continue;
      skipDepth = null;
    }
    if (filtering && !keep.has(s.spanId)) continue;
    const collapsed = view.collapsed.has(s.spanId) && s.childIds.length > 0;
    rows.push({
      span: s,
      left: (s.startOffsetMs - startMs) / span,
      width: s.durationMs / span,
      hasChildren: s.childIds.length > 0,
      collapsed,
      hiddenCount: collapsed ? descendants(s.spanId) : 0,
    });
    if (collapsed) skipDepth = s.depth;
  }
  return rows;
}

/** Tick marks for the time axis: about `count` round-numbered steps. */
export function timeTicks(startMs: number, endMs: number, count = 6): number[] {
  const range = Math.max(endMs - startMs, 1e-6);
  const raw = range / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let t = Math.ceil(startMs / step) * step; t <= endMs + 1e-9; t += step)
    ticks.push(Number(t.toFixed(6)));
  return ticks;
}

/** Window centered on a span, padded so its neighbours stay visible. */
export function zoomTo(s: Span, traceDurationMs: number): { startMs: number; endMs: number } {
  const pad = Math.max(s.durationMs * 0.15, 0.05);
  return {
    startMs: Math.max(0, s.startOffsetMs - pad),
    endMs: Math.min(
      Math.max(traceDurationMs, s.startOffsetMs + s.durationMs),
      s.startOffsetMs + s.durationMs + pad,
    ),
  };
}
