import { dateTime64ToNanos } from '@tracepulse/span-schema';
import { exclusiveTime } from './intervals.js';
import type {
  DependencyCall,
  ReconstructedSpan,
  ServiceContribution,
  SpanInput,
  TraceModel,
  TraceWarning,
} from './model.js';

export interface ReconstructOptions {
  /**
   * Services known to be instrumented. A CLIENT call to one of them without a
   * matching SERVER span means the downstream part of the trace is missing.
   */
  knownServices?: ReadonlySet<string>;
  /** Spans ingested within this long of `now` may still have siblings in flight. */
  settleMs?: number;
  now?: number;
  /** How many slow operations to report. */
  slowOperationCount?: number;
}

const NS_PER_MS = 1e6;

interface Node {
  input: SpanInput;
  id: string;
  parent: Node | null;
  children: Node[];
  /** Nanoseconds relative to the earliest raw start; skew-corrected after `correctSkew`. */
  start: number;
  end: number;
  skew: number;
  orphan: boolean;
  depth: number;
  exclusive: number;
  critical: number;
  onCriticalPath: boolean;
  overlapsSibling: boolean;
  isError: boolean;
}

/**
 * Rebuild a trace tree from stored spans.
 *
 * The result never assumes completeness: a trace is reported complete only
 * when it has exactly one root, every parent reference resolves, every call to
 * an instrumented service has its server span, and no span arrived so
 * recently that others may still be in the pipeline.
 */
export function reconstructTrace(rows: SpanInput[], options: ReconstructOptions = {}): TraceModel {
  if (rows.length === 0) throw new RangeError('cannot reconstruct a trace without spans');
  const warnings: TraceWarning[] = [];
  const traceId = rows[0]!.trace_id;

  // 1. Deduplicate deliveries of the same span.
  const unique = new Map<string, SpanInput>();
  for (const row of rows) {
    const existing = unique.get(row.span_id);
    if (!existing || (row.ingested_at ?? '') > (existing.ingested_at ?? '')) {
      unique.set(row.span_id, row);
    }
  }
  const duplicateSpanCount = rows.length - unique.size;
  if (duplicateSpanCount > 0) {
    warnings.push({
      code: 'duplicate_spans',
      message: `${duplicateSpanCount} duplicate span deliveries were ignored`,
    });
  }

  // 2. Relative nanosecond times (absolute values exceed 2^53).
  const rawStarts = [...unique.values()].map((s) => dateTime64ToNanos(s.start_time));
  const base = rawStarts.reduce((min, v) => (v < min ? v : min));
  const nodes = new Map<string, Node>();
  for (const input of unique.values()) {
    const start = Number(dateTime64ToNanos(input.start_time) - base);
    const end = Math.max(start, Number(dateTime64ToNanos(input.end_time) - base));
    nodes.set(input.span_id, {
      input,
      id: input.span_id,
      parent: null,
      children: [],
      start,
      end,
      skew: 0,
      orphan: false,
      depth: 0,
      exclusive: 0,
      critical: 0,
      onCriticalPath: false,
      overlapsSibling: false,
      isError: input.status_code === 'ERROR' || input.http_status_code >= 500,
    });
  }

  // 3. Parent links, rejecting self-references, unknown parents and cycles.
  for (const node of nodes.values()) {
    const parentId = node.input.parent_span_id;
    if (!parentId) continue;
    const parent = nodes.get(parentId);
    if (parentId === node.id) {
      node.orphan = true;
      warnings.push({
        code: 'invalid_parent',
        message: 'span names itself as parent',
        spanId: node.id,
      });
    } else if (!parent) {
      node.orphan = true;
      warnings.push({
        code: 'missing_parent',
        message: `parent ${parentId} has not been received`,
        spanId: node.id,
      });
    } else {
      node.parent = parent;
    }
  }
  for (const node of nodes.values()) {
    const seen = new Set<Node>([node]);
    for (let p = node.parent; p; p = p.parent) {
      if (seen.has(p)) {
        warnings.push({
          code: 'invalid_parent',
          message: 'parent chain forms a cycle',
          spanId: node.id,
        });
        node.parent = null;
        node.orphan = true;
        break;
      }
      seen.add(p);
    }
  }
  for (const node of nodes.values()) node.parent?.children.push(node);

  // 4. Roots. Orphans are shown at the top level so nothing is hidden.
  const roots = [...nodes.values()].filter((n) => !n.input.parent_span_id);
  const topLevel = [...nodes.values()].filter((n) => !n.parent);
  if (roots.length === 0) {
    warnings.push({ code: 'missing_root', message: 'the root span has not been received' });
  } else if (roots.length > 1) {
    warnings.push({ code: 'multiple_roots', message: `${roots.length} spans have no parent` });
  }
  const byLength = (a: Node, b: Node) => b.end - b.start - (a.end - a.start) || a.start - b.start;
  const primary = [...(roots.length > 0 ? roots : topLevel)].sort(byLength)[0]!;

  // 5. Clock skew across host boundaries, then re-anchor at the earliest start.
  for (const top of topLevel) correctSkew(top, 0, warnings);
  const minStart = Math.min(...[...nodes.values()].map((n) => n.start));
  for (const node of nodes.values()) {
    node.start -= minStart;
    node.end -= minStart;
  }
  const traceStart = base + BigInt(Math.round(minStart));

  // 6. Ordering, depth, exclusive time and sibling overlap.
  const ordered: Node[] = [];
  const visit = (node: Node, depth: number) => {
    node.depth = depth;
    node.children.sort((a, b) => a.start - b.start || a.end - b.end);
    node.exclusive = exclusiveTime(node, node.children);
    let runningEnd = -Infinity;
    let runningOwner: Node | null = null;
    for (const child of node.children) {
      if (child.start < runningEnd) {
        child.overlapsSibling = true;
        if (runningOwner) runningOwner.overlapsSibling = true;
      }
      if (child.end > runningEnd) {
        runningEnd = child.end;
        runningOwner = child;
      }
    }
    ordered.push(node);
    for (const child of node.children) visit(child, depth + 1);
  };
  const tops = [
    primary,
    ...topLevel.filter((n) => n !== primary).sort((a, b) => a.start - b.start),
  ];
  for (const top of tops) visit(top, 0);

  // 7. Critical path through the primary root.
  const criticalPath: string[] = [];
  walkCriticalPath(primary, primary.end, criticalPath);

  // 8. Dependencies between services, from CLIENT spans.
  const dependencies = new Map<string, DependencyCall>();
  for (const node of nodes.values()) {
    if (node.input.span_kind !== 'CLIENT') continue;
    const server = node.children.find(
      (c) => c.input.span_kind === 'SERVER' && c.input.service_name !== node.input.service_name,
    );
    const to = server?.input.service_name || node.input.peer_service || 'unknown';
    if (!server && options.knownServices?.has(to)) {
      warnings.push({
        code: 'missing_downstream',
        message: `call to ${to} has no server span (lost, still in flight, or the call never arrived)`,
        spanId: node.id,
      });
    }
    const key = `${node.input.service_name}->${to}`;
    const dep = dependencies.get(key) ?? {
      from: node.input.service_name,
      to,
      calls: 0,
      errors: 0,
      totalMs: 0,
      overheadMs: 0,
    };
    const clientNs = node.end - node.start;
    dep.calls++;
    if (node.isError) dep.errors++;
    dep.totalMs += clientNs / NS_PER_MS;
    if (server) dep.overheadMs += Math.max(0, clientNs - (server.end - server.start)) / NS_PER_MS;
    dependencies.set(key, dep);
  }

  // 9. Per-service contribution.
  const services = new Map<string, ServiceContribution>();
  for (const node of nodes.values()) {
    const name = node.input.service_name;
    const s = services.get(name) ?? {
      service: name,
      spanCount: 0,
      errorCount: 0,
      exclusiveMs: 0,
      criticalPathMs: 0,
    };
    s.spanCount++;
    if (node.isError) s.errorCount++;
    s.exclusiveMs += node.exclusive / NS_PER_MS;
    s.criticalPathMs += node.critical / NS_PER_MS;
    services.set(name, s);
  }

  // 10. Error propagation: from each originating error up through failing ancestors.
  const errorPaths: string[][] = [];
  for (const node of nodes.values()) {
    if (!node.isError || node.children.some((c) => subtreeHasError(c))) continue;
    const path = [node.id];
    for (let p = node.parent; p?.isError; p = p.parent) path.push(p.id);
    errorPaths.push(path);
  }
  errorPaths.sort((a, b) => b.length - a.length);

  // 11. Freshness: spans that just arrived may have siblings still in flight.
  const settleMs = options.settleMs ?? 10_000;
  const latestIngest = Math.max(
    ...[...nodes.values()].map((n) =>
      n.input.ingested_at ? Date.parse(`${n.input.ingested_at.replace(' ', 'T')}Z`) : 0,
    ),
  );
  if (latestIngest > 0 && (options.now ?? Date.now()) - latestIngest < settleMs) {
    warnings.push({
      code: 'recently_ingested',
      message: 'spans arrived in the last few seconds; more may still be in the pipeline',
    });
  }

  const incompleteCodes = new Set([
    'missing_root',
    'missing_parent',
    'invalid_parent',
    'missing_downstream',
    'recently_ingested',
  ]);
  const duration = Math.max(...[...nodes.values()].map((n) => n.end));
  const spans = ordered.map((n) => toSpan(n));

  return {
    traceId,
    startTime: new Date(Number(traceStart / 1_000_000n)).toISOString(),
    durationMs: duration / NS_PER_MS,
    spanCount: nodes.size,
    duplicateSpanCount,
    serviceCount: services.size,
    services: [...services.keys()].sort(),
    status: [...nodes.values()].some((n) => n.isError) ? 'ERROR' : 'OK',
    rootOperation: roots.length > 0 ? primary.input.span_name : null,
    rootService: roots.length > 0 ? primary.input.service_name : null,
    complete: !warnings.some((w) => incompleteCodes.has(w.code)),
    warnings,
    spans,
    criticalPath,
    serviceContributions: [...services.values()].sort(
      (a, b) => b.criticalPathMs - a.criticalPathMs,
    ),
    dependencies: [...dependencies.values()].sort((a, b) => b.totalMs - a.totalMs),
    errorPaths,
    slowOperations: criticalPath
      .map((id) => nodes.get(id)!)
      .sort((a, b) => b.exclusive - a.exclusive)
      .slice(0, options.slowOperationCount ?? 5)
      .map((n) => ({
        spanId: n.id,
        service: n.input.service_name,
        name: n.input.span_name,
        exclusiveMs: n.exclusive / NS_PER_MS,
      })),
  };
}

/**
 * Spans from different services come from different hosts whose clocks can
 * disagree. When a child from another service falls outside its parent (which
 * is causally impossible), shift the child's whole subtree so it sits inside:
 * centred when it fits, start-aligned when the child is longer than its parent.
 * Spans from the same service share a clock and are never moved relative to
 * each other.
 */
function correctSkew(node: Node, inherited: number, warnings: TraceWarning[]): void {
  node.start += inherited;
  node.end += inherited;
  node.skew = inherited;
  for (const child of node.children) {
    let shift = inherited;
    if (child.input.service_name !== node.input.service_name) {
      const childStart = child.start + inherited;
      const childEnd = child.end + inherited;
      if (childStart < node.start || childEnd > node.end) {
        const childLength = childEnd - childStart;
        const parentLength = node.end - node.start;
        const target =
          childLength <= parentLength ? node.start + (parentLength - childLength) / 2 : node.start;
        shift += target - childStart;
        warnings.push({
          code: 'clock_skew_adjusted',
          message: `${child.input.service_name} span shifted by ${((target - childStart) / NS_PER_MS).toFixed(3)} ms to sit inside its ${node.input.service_name} parent`,
          spanId: child.id,
        });
      }
    }
    correctSkew(child, shift, warnings);
  }
}

/**
 * Walk backwards from the end of `node`: the child that finishes last before
 * the cursor is what the parent was waiting on; time with no child running
 * belongs to the node itself.
 */
function walkCriticalPath(node: Node, bound: number, path: string[]): void {
  node.onCriticalPath = true;
  path.push(node.id);
  let cursor = Math.min(node.end, bound);
  const children = [...node.children].sort((a, b) => b.end - a.end);
  for (const child of children) {
    if (cursor <= node.start) break;
    if (child.start >= cursor) continue;
    const childEnd = Math.min(child.end, cursor);
    node.critical += cursor - childEnd;
    walkCriticalPath(child, childEnd, path);
    cursor = Math.max(node.start, child.start);
  }
  node.critical += Math.max(0, cursor - node.start);
}

function subtreeHasError(node: Node): boolean {
  return node.isError || node.children.some(subtreeHasError);
}

function toSpan(n: Node): ReconstructedSpan {
  const input = n.input;
  const events = (input.event_names ?? []).map((name, i) => ({
    name,
    offsetMs: input.event_times?.[i]
      ? (Number(dateTime64ToNanos(input.event_times[i]!) - dateTime64ToNanos(input.start_time)) +
          n.start) /
        NS_PER_MS
      : n.start / NS_PER_MS,
    attributes: input.event_attributes?.[i] ?? {},
  }));
  return {
    spanId: n.id,
    parentSpanId: input.parent_span_id || null,
    depth: n.depth,
    childIds: n.children.map((c) => c.id),
    service: input.service_name,
    name: input.span_name,
    kind: input.span_kind,
    startOffsetMs: n.start / NS_PER_MS,
    durationMs: (n.end - n.start) / NS_PER_MS,
    exclusiveMs: n.exclusive / NS_PER_MS,
    skewAdjustmentMs: n.skew / NS_PER_MS,
    status: n.isError ? 'ERROR' : 'OK',
    statusMessage: input.status_message,
    httpStatusCode: input.http_status_code || null,
    httpMethod: input.http_method ?? '',
    httpRoute: input.http_route ?? '',
    errorType: input.error_type,
    peerService: input.peer_service,
    orphan: n.orphan,
    onCriticalPath: n.onCriticalPath,
    criticalPathMs: n.critical / NS_PER_MS,
    overlapsSibling: n.overlapsSibling,
    attributes: input.attributes ?? {},
    events,
  };
}
