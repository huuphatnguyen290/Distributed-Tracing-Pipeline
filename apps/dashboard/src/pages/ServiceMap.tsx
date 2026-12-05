import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Background, Controls, Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, qs } from '../api';
import type {
  DependencyEdge,
  DependencyGraph,
  RedMetrics,
  RedSeries,
  ServiceSummary,
  TraceSummary,
} from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import {
  Badge,
  Empty,
  PageHeader,
  Panel,
  Query,
  RangePicker,
  Stat,
  useRange,
} from '../components/ui';
import { compact, healthOf, ms, pct, rate } from '../format';

interface ServiceNodeData extends Record<string, unknown> {
  service: string;
  external: boolean;
  summary: ServiceSummary | undefined;
  selected: boolean;
}

function ServiceNode({ data }: NodeProps<Node<ServiceNodeData>>) {
  const s = data.summary;
  const health = data.external ? 'unknown' : healthOf(s?.errorRate, s?.stalenessSeconds);
  return (
    <div
      className={`svc-node ${data.selected ? 'selected' : ''} ${data.external ? 'external' : ''}`}
    >
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <div className="svc-title">
        <span
          className={`dot ${health === 'unknown' ? '' : health}`}
          aria-label={`health ${health}`}
        />
        {data.service}
      </div>
      {data.external ? (
        <div className="panel-sub">external · not instrumented</div>
      ) : (
        <div className="svc-metrics">
          <span>
            <b>{compact(s?.requests)}</b>req
          </span>
          <span>
            <b>{pct(s?.errorRate)}</b>err
          </span>
          <span>
            <b>{ms(s?.p99Ms)}</b>p99
          </span>
        </div>
      )}
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </div>
  );
}

const nodeTypes = { service: ServiceNode };

/** Columns by longest path from an entry service, so calls flow left to right. */
function layout(graph: DependencyGraph): Map<string, { x: number; y: number }> {
  const incoming = new Map<string, number>();
  for (const n of graph.nodes) incoming.set(n.service, 0);
  for (const e of graph.edges) incoming.set(e.target, (incoming.get(e.target) ?? 0) + 1);
  const depth = new Map<string, number>();
  const visit = (service: string, d: number, seen: Set<string>) => {
    if (seen.has(service)) return;
    if ((depth.get(service) ?? -1) >= d) return;
    depth.set(service, d);
    const next = new Set(seen).add(service);
    for (const e of graph.edges) if (e.source === service) visit(e.target, d + 1, next);
  };
  for (const [service, count] of incoming) if (count === 0) visit(service, 0, new Set());
  for (const n of graph.nodes) if (!depth.has(n.service)) depth.set(n.service, 0);
  const columns = new Map<number, string[]>();
  for (const [service, d] of [...depth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    columns.set(d, [...(columns.get(d) ?? []), service]);
  }
  const positions = new Map<string, { x: number; y: number }>();
  for (const [d, services] of columns) {
    services.forEach((s, i) =>
      positions.set(s, { x: d * 290, y: (i - (services.length - 1) / 2) * 140 }),
    );
  }
  return positions;
}

function edgeLabel(e: DependencyEdge): string {
  return `${rate(e.callsPerSecond)} · ${pct(e.errorRate)} err · p95 ${ms(e.p95Ms)}`;
}

function ServicePanel({ service, range }: { service: string; range: string }) {
  const detail = useQuery({
    queryKey: ['service', service, range],
    queryFn: () =>
      api<{
        totals: RedMetrics | null;
        endpoints: RedMetrics[];
        series: RedSeries;
        upstream: DependencyEdge[];
        downstream: DependencyEdge[];
      }>(`/api/services/${encodeURIComponent(service)}${qs({ range })}`),
    refetchInterval: 15_000,
  });
  const traces = useQuery({
    queryKey: ['service-traces', service, range],
    queryFn: () =>
      api<{ traces: TraceSummary[] }>(
        `/api/traces${qs({ range, service, sort: 'duration', limit: 8 })}`,
      ),
  });
  const failing = useQuery({
    queryKey: ['service-failing', service, range],
    queryFn: () =>
      api<{ traces: TraceSummary[] }>(
        `/api/traces${qs({ range, service, status: 'error', limit: 8 })}`,
      ),
  });

  return (
    <Panel
      title={service}
      sub="selected service"
      actions={
        <Link to={`/traces?service=${encodeURIComponent(service)}&range=${range}`}>
          Search its traces
        </Link>
      }
    >
      <Query query={detail} height={300}>
        {(d) => (
          <div className="stack">
            <div
              className="stats"
              style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', marginBottom: 0 }}
            >
              <Stat label="Throughput" value={rate(d.totals?.requestsPerSecond)} />
              <Stat label="Error rate" value={pct(d.totals?.errorRate)} />
              <Stat label="p99" value={ms(d.totals?.p99Ms)} />
            </div>
            <TimeSeriesChart
              data={d.series.points}
              series={[
                { key: 'p50Ms', label: 'p50', color: SERIES[1] },
                { key: 'p99Ms', label: 'p99', color: SERIES[3] },
              ]}
              format={(v) => ms(v)}
              height={150}
            />
            <table className="data">
              <thead>
                <tr>
                  <th>Endpoint</th>
                  <th className="num">Req/s</th>
                  <th className="num">Err</th>
                  <th className="num">p99</th>
                </tr>
              </thead>
              <tbody>
                {d.endpoints.map((e) => (
                  <tr key={`${e.method} ${e.route}`}>
                    <td className="truncate">
                      {e.method} {e.route || '(no route)'}
                    </td>
                    <td className="num">{compact(e.requestsPerSecond)}</td>
                    <td className="num">{pct(e.errorRate)}</td>
                    <td className="num">{ms(e.p99Ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div>
              <div className="panel-sub">Related traces</div>
              {[...(failing.data?.traces ?? []), ...(traces.data?.traces ?? [])]
                .filter((t, i, all) => all.findIndex((o) => o.traceId === t.traceId) === i)
                .slice(0, 10)
                .map((t) => (
                  <div
                    key={t.traceId}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '3px 0',
                    }}
                  >
                    <Link to={`/traces/${t.traceId}`} className="mono">
                      {t.traceId.slice(0, 12)}
                    </Link>
                    <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                      {t.rootOperation}
                    </span>
                    <span>
                      {ms(t.durationMs)} {t.errorSpanCount > 0 && <Badge tone="bad">error</Badge>}
                    </span>
                  </div>
                ))}
              {traces.data?.traces.length === 0 && <Empty>No traces in range.</Empty>}
            </div>
          </div>
        )}
      </Query>
    </Panel>
  );
}

export function ServiceMapPage() {
  const [range, setRange] = useRange('15m');
  const [params, setParams] = useSearchParams();
  const selected = params.get('service');
  const graph = useQuery({
    queryKey: ['dependencies', range],
    queryFn: () => api<DependencyGraph>(`/api/dependencies${qs({ range })}`),
    refetchInterval: 15_000,
  });
  const services = useQuery({
    queryKey: ['services', range],
    queryFn: () => api<{ services: ServiceSummary[] }>(`/api/services${qs({ range })}`),
    refetchInterval: 15_000,
  });

  const { nodes, edges } = useMemo(() => {
    if (!graph.data) return { nodes: [] as Node<ServiceNodeData>[], edges: [] as Edge[] };
    const positions = layout(graph.data);
    const summaries = new Map(services.data?.services.map((s) => [s.service, s]));
    const nodes: Node<ServiceNodeData>[] = graph.data.nodes.map((n) => ({
      id: n.service,
      type: 'service',
      position: positions.get(n.service) ?? { x: 0, y: 0 },
      data: {
        service: n.service,
        external: n.external,
        summary: summaries.get(n.service),
        selected: n.service === selected,
      },
    }));
    const edges: Edge[] = graph.data.edges.map((e) => {
      const failing = e.errorRate >= 0.05 || e.timeoutRate >= 0.01;
      const color = failing
        ? 'var(--critical)'
        : e.errorRate > 0
          ? 'var(--warning)'
          : 'var(--axis)';
      return {
        id: `${e.source}->${e.target}`,
        source: e.source,
        target: e.target,
        label: edgeLabel(e),
        animated: e.callsPerSecond > 0,
        style: { stroke: color, strokeWidth: Math.min(4, 1.5 + Math.log10(1 + e.callsPerSecond)) },
        markerEnd: { type: MarkerType.ArrowClosed, color },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 4,
      };
    });
    return { nodes, edges };
  }, [graph.data, services.data, selected]);

  return (
    <>
      <PageHeader
        title="Service map"
        description="Dependencies derived from client and server spans in the selected range: nothing here is configured by hand. Edge labels show calls per second, error rate and p95 latency as the caller saw them."
        actions={<RangePicker value={range} onChange={setRange} />}
      />
      <div
        className="grid"
        style={{
          gridTemplateColumns: selected ? 'minmax(0, 1fr) 420px' : '1fr',
          alignItems: 'start',
        }}
      >
        <Panel flush>
          <Query query={graph} height={560}>
            {(g) =>
              g.nodes.length === 0 ? (
                <Empty>
                  No calls between services in the last {range}. Generate traffic from the Chaos
                  Lab.
                </Empty>
              ) : (
                <div className="service-map">
                  <ReactFlow
                    nodes={nodes}
                    edges={edges}
                    nodeTypes={nodeTypes}
                    forceColorMode="dark"
                    fitView
                    fitViewOptions={{ padding: 0.25 }}
                    nodesConnectable={false}
                    proOptions={{ hideAttribution: true }}
                    onNodeClick={(_, node) =>
                      setParams((p) => {
                        if (p.get('service') === node.id) p.delete('service');
                        else p.set('service', node.id);
                        return p;
                      })
                    }
                  >
                    <Background color="#2a313c" gap={24} />
                    <Controls showInteractive={false} />
                  </ReactFlow>
                </div>
              )
            }
          </Query>
        </Panel>
        {selected && <ServicePanel service={selected} range={range} />}
      </div>
      {graph.data && graph.data.edges.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <Panel title="Dependencies" sub="one row per caller → callee" flush>
            <table className="data">
              <thead>
                <tr>
                  <th>Caller</th>
                  <th>Callee</th>
                  <th className="num">Calls/s</th>
                  <th className="num">Error rate</th>
                  <th className="num">Timeouts</th>
                  <th className="num">Avg</th>
                  <th className="num">p95</th>
                  <th className="num">p99</th>
                </tr>
              </thead>
              <tbody>
                {graph.data.edges.map((e) => (
                  <tr key={`${e.source}-${e.target}`}>
                    <td>{e.source}</td>
                    <td>
                      {e.target} {!e.instrumented && <Badge plain>external</Badge>}
                    </td>
                    <td className="num">{compact(e.callsPerSecond)}</td>
                    <td className="num">{pct(e.errorRate)}</td>
                    <td className="num">{pct(e.timeoutRate)}</td>
                    <td className="num">{ms(e.avgMs)}</td>
                    <td className="num">{ms(e.p95Ms)}</td>
                    <td className="num">{ms(e.p99Ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </div>
      )}
    </>
  );
}
