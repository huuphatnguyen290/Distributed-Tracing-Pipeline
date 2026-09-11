import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { TraceModel } from '../api';
import { SERIES } from '../components/charts';
import { Badge, PageHeader, Panel, Query, Stat } from '../components/ui';
import { dateTime, ms, num, pct } from '../format';
import { timeTicks, waterfallRows, zoomTo } from '../waterfall';

type Span = TraceModel['spans'][number];

/** Service colours follow the order services appear in the trace, capped to the validated slots. */
function serviceColors(services: string[]): Map<string, string> {
  const slots = Object.values(SERIES);
  return new Map(services.map((s, i) => [s, slots[i] ?? 'var(--text-muted)']));
}

const WARNING_TEXT: Record<string, string> = {
  missing_root: 'The root span has not arrived: it was lost, or is still in the pipeline.',
  multiple_roots: 'More than one span claims to be the root.',
  missing_parent: 'Some spans reference a parent that is not stored.',
  invalid_parent: 'A parent reference would create a cycle and was ignored.',
  duplicate_spans: 'Some spans were delivered more than once; each is shown once.',
  clock_skew_adjusted: 'Spans from another host were shifted to sit inside their parent.',
  missing_downstream: 'A client call has no matching server span from the called service.',
  recently_ingested: 'Spans arrived in the last few seconds; more may still be in the pipeline.',
};

function SpanInspector({ span, color }: { span: Span; color: string }) {
  return (
    <div className="stack">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="swatch" style={{ background: color, width: 14, height: 8 }} />
        <b>{span.name}</b>
        {span.status === 'ERROR' ? <Badge tone="bad">error</Badge> : <Badge tone="ok">ok</Badge>}
        {span.onCriticalPath && <Badge tone="info">critical path</Badge>}
        {span.overlapsSibling && <Badge plain>runs concurrently</Badge>}
        {span.orphan && <Badge tone="warn">parent missing</Badge>}
      </div>
      <dl className="kv">
        <dt>Service</dt>
        <dd>{span.service}</dd>
        <dt>Kind</dt>
        <dd>{span.kind}</dd>
        <dt>Span ID</dt>
        <dd>{span.spanId}</dd>
        <dt>Parent</dt>
        <dd>{span.parentSpanId ?? '—'}</dd>
        <dt>Start</dt>
        <dd>+{ms(span.startOffsetMs)}</dd>
        <dt>Duration</dt>
        <dd>{ms(span.durationMs)}</dd>
        <dt>Self time</dt>
        <dd>{ms(span.exclusiveMs)}</dd>
        {span.skewAdjustmentMs !== 0 && (
          <>
            <dt>Clock skew fix</dt>
            <dd>{ms(span.skewAdjustmentMs)}</dd>
          </>
        )}
        {span.httpMethod && (
          <>
            <dt>HTTP</dt>
            <dd>
              {span.httpMethod} {span.httpRoute} → {span.httpStatusCode ?? '—'}
            </dd>
          </>
        )}
        {span.peerService && (
          <>
            <dt>Peer</dt>
            <dd>{span.peerService}</dd>
          </>
        )}
        {span.errorType && (
          <>
            <dt>Error type</dt>
            <dd>{span.errorType}</dd>
          </>
        )}
        {span.statusMessage && (
          <>
            <dt>Status message</dt>
            <dd>{span.statusMessage}</dd>
          </>
        )}
      </dl>
      {span.events.length > 0 && (
        <div>
          <div className="panel-sub" style={{ marginBottom: 4 }}>
            Events
          </div>
          {span.events.map((e, i) => (
            <div key={i} className="callout bad" style={{ marginBottom: 6 }}>
              <b>{e.name}</b> at +{ms(e.offsetMs)}
              <dl className="kv" style={{ marginTop: 4 }}>
                {Object.entries(e.attributes).map(([k, v]) => (
                  <Fragmented key={k} k={k} v={v} />
                ))}
              </dl>
            </div>
          ))}
        </div>
      )}
      {Object.keys(span.attributes).length > 0 && (
        <div>
          <div className="panel-sub" style={{ marginBottom: 4 }}>
            Attributes
          </div>
          <dl className="kv">
            {Object.entries(span.attributes)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => (
                <Fragmented key={k} k={k} v={v} />
              ))}
          </dl>
        </div>
      )}
    </div>
  );
}

function Fragmented({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

function Waterfall({ trace }: { trace: TraceModel }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [services, setServices] = useState<Set<string>>(new Set());
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [zoom, setZoom] = useState<{ startMs: number; endMs: number } | undefined>();
  const [selected, setSelected] = useState<string | null>(trace.spans[0]?.spanId ?? null);
  const colors = useMemo(() => serviceColors(trace.services), [trace.services]);

  const rows = waterfallRows(trace, {
    collapsed,
    services,
    errorsOnly,
    ...(zoom && { window: zoom }),
  });
  const start = zoom?.startMs ?? 0;
  const end = zoom?.endMs ?? trace.durationMs;
  const ticks = timeTicks(start, end, 6);
  const selectedSpan = trace.spans.find((s) => s.spanId === selected);

  const toggle = (id: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div
      className="grid"
      style={{ gridTemplateColumns: 'minmax(0, 1fr) 360px', alignItems: 'start' }}
    >
      <Panel
        title="Waterfall"
        sub={`${rows.length} of ${trace.spanCount} spans shown`}
        actions={
          <>
            <div className="segmented" role="group" aria-label="Filter by service">
              {trace.services.map((s) => (
                <button
                  type="button"
                  key={s}
                  className={services.has(s) ? 'active' : ''}
                  aria-pressed={services.has(s)}
                  onClick={() =>
                    setServices((cur) => {
                      const next = new Set(cur);
                      if (next.has(s)) next.delete(s);
                      else next.add(s);
                      return next;
                    })
                  }
                >
                  <span className="swatch" style={{ background: colors.get(s), marginRight: 6 }} />
                  {s}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={errorsOnly ? 'primary small' : 'small'}
              onClick={() => setErrorsOnly(!errorsOnly)}
            >
              Errors only
            </button>
            {zoom && (
              <button type="button" className="small" onClick={() => setZoom(undefined)}>
                Reset zoom
              </button>
            )}
            <button type="button" className="small" onClick={() => setCollapsed(new Set())}>
              Expand all
            </button>
          </>
        }
        flush
      >
        <div className="waterfall" role="tree" aria-label="Span waterfall">
          <div className="wf-axis">
            <div className="wf-label" style={{ color: 'var(--text-secondary)' }}>
              Service · operation
            </div>
            <div className="wf-ticks">
              {ticks.map((t) => (
                <span
                  key={t}
                  className="wf-tick"
                  style={{ left: `${((t - start) / (end - start)) * 100}%` }}
                >
                  {ms(t)}
                </span>
              ))}
            </div>
          </div>
          {rows.map(({ span, left, width, hasChildren, collapsed: isCollapsed, hiddenCount }) => {
            const barLeft = Math.max(0, left);
            const barRight = Math.min(1, left + width);
            const visible = barRight > 0 && barLeft < 1;
            return (
              <div
                key={span.spanId}
                role="treeitem"
                aria-expanded={hasChildren ? !isCollapsed : undefined}
                aria-selected={selected === span.spanId}
                className={`wf-row ${selected === span.spanId ? 'selected' : ''}`}
                onClick={() => setSelected(span.spanId)}
                onDoubleClick={() => setZoom(zoomTo(span, trace.durationMs))}
                title="Click to inspect, double-click to zoom"
              >
                <div className="wf-label" style={{ paddingLeft: 8 + span.depth * 14 }}>
                  {hasChildren ? (
                    <button
                      type="button"
                      className="wf-toggle"
                      aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle(span.spanId);
                      }}
                    >
                      {isCollapsed ? '▶' : '▼'}
                    </button>
                  ) : (
                    <span style={{ width: 18, flex: 'none' }} />
                  )}
                  <span
                    className="swatch"
                    style={{ background: colors.get(span.service), width: 4, height: 14 }}
                  />
                  <span className="wf-service">{span.service}</span>
                  <span className="wf-name" title={span.name}>
                    {span.name}
                  </span>
                  {span.status === 'ERROR' && <Badge tone="bad">err</Badge>}
                  {isCollapsed && <Badge plain>+{hiddenCount}</Badge>}
                </div>
                <div className="wf-track">
                  {ticks.map((t) => (
                    <span
                      key={t}
                      className="wf-gridline"
                      style={{ left: `${((t - start) / (end - start)) * 100}%` }}
                    />
                  ))}
                  {visible && (
                    <span
                      className={`wf-bar ${span.status === 'ERROR' ? 'error' : ''} ${span.onCriticalPath ? 'critical-path' : ''}`}
                      style={{
                        left: `${barLeft * 100}%`,
                        width: `${(barRight - barLeft) * 100}%`,
                        background: colors.get(span.service),
                        opacity: span.overlapsSibling ? 0.8 : 1,
                      }}
                    />
                  )}
                  {span.events.map((e, i) => {
                    const at = (span.startOffsetMs + e.offsetMs - start) / (end - start);
                    return at >= 0 && at <= 1 ? (
                      <span
                        key={i}
                        className="wf-event"
                        style={{ left: `${at * 100}%` }}
                        title={e.name}
                      />
                    ) : null;
                  })}
                  {visible && (
                    <span
                      className="wf-bar-label"
                      style={
                        barRight < 0.8
                          ? { left: `calc(${barRight * 100}% + 6px)` }
                          : { right: `calc(${(1 - barLeft) * 100}% + 6px)` }
                      }
                    >
                      {ms(span.durationMs)}
                      {span.overlapsSibling ? ' ∥' : ''}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="panel-sub" style={{ padding: '8px 14px' }}>
          Outlined bars are on the critical path; red outline marks failed spans; ∥ marks spans
          running concurrently with a sibling; red ticks are exception events. Double-click a row to
          zoom to it.
        </div>
      </Panel>
      <Panel title="Span details">
        {selectedSpan ? (
          <SpanInspector span={selectedSpan} color={colors.get(selectedSpan.service) ?? ''} />
        ) : (
          'Select a span.'
        )}
      </Panel>
    </div>
  );
}

export function TraceDetailPage() {
  const { traceId = '' } = useParams();
  const trace = useQuery({
    queryKey: ['trace', traceId],
    queryFn: () => api<TraceModel>(`/api/traces/${traceId}`),
    // A trace that is still arriving gets refreshed until it settles.
    refetchInterval: (q) =>
      q.state.data?.warnings.some((w) => w.code === 'recently_ingested') ? 3000 : false,
  });

  return (
    <>
      <PageHeader
        title="Trace"
        description={
          <span className="mono">
            {traceId} · <Link to="/traces">back to search</Link>
          </span>
        }
      />
      <Query query={trace} height={400}>
        {(t) => {
          const colors = serviceColors(t.services);
          const totalCritical = t.serviceContributions.reduce((n, c) => n + c.criticalPathMs, 0);
          return (
            <div className="stack">
              <div className="stats">
                <Stat
                  label="Root operation"
                  value={<span style={{ fontSize: 15 }}>{t.rootOperation ?? '—'}</span>}
                  note={t.rootService ?? 'root missing'}
                />
                <Stat label="Duration" value={ms(t.durationMs)} note={dateTime(t.startTime)} />
                <Stat
                  label="Spans"
                  value={num(t.spanCount)}
                  note={
                    t.duplicateSpanCount
                      ? `${t.duplicateSpanCount} duplicates collapsed`
                      : 'no duplicates'
                  }
                />
                <Stat label="Services" value={num(t.serviceCount)} />
                <Stat
                  label="Status"
                  value={
                    t.status === 'ERROR' ? (
                      <Badge tone="bad">error</Badge>
                    ) : (
                      <Badge tone="ok">ok</Badge>
                    )
                  }
                  note={t.errorPaths.length ? `${t.errorPaths.length} error path(s)` : undefined}
                />
                <Stat
                  label="Completeness"
                  value={
                    t.complete ? (
                      <Badge tone="ok">complete</Badge>
                    ) : (
                      <Badge tone="warn">possibly incomplete</Badge>
                    )
                  }
                />
              </div>
              {t.warnings.length > 0 && (
                <div className={`callout ${t.complete ? '' : 'warn'}`}>
                  {[...new Set(t.warnings.map((w) => w.code))].map((code) => (
                    <div key={code}>
                      <b>{code.replaceAll('_', ' ')}</b>: {WARNING_TEXT[code] ?? ''} (
                      {t.warnings.filter((w) => w.code === code).length})
                    </div>
                  ))}
                </div>
              )}
              <Waterfall trace={t} />
              <div className="grid cols-2">
                <Panel
                  title="Where the time went"
                  sub="critical-path time and self time per service"
                  flush
                >
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Service</th>
                        <th className="num">Spans</th>
                        <th className="num">Errors</th>
                        <th className="num">Self time</th>
                        <th className="num">Critical path</th>
                        <th className="num">Share</th>
                      </tr>
                    </thead>
                    <tbody>
                      {t.serviceContributions.map((c) => (
                        <tr key={c.service}>
                          <td>
                            <span
                              className="swatch"
                              style={{ background: colors.get(c.service), marginRight: 8 }}
                            />
                            {c.service}
                          </td>
                          <td className="num">{c.spanCount}</td>
                          <td className="num">{c.errorCount}</td>
                          <td className="num">{ms(c.exclusiveMs)}</td>
                          <td className="num">{ms(c.criticalPathMs)}</td>
                          <td className="num">
                            {totalCritical ? pct(c.criticalPathMs / totalCritical) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Panel>
                <Panel title="Slowest operations on the critical path" flush>
                  <table className="data">
                    <tbody>
                      {t.slowOperations.map((s) => (
                        <tr key={s.spanId}>
                          <td>{s.service}</td>
                          <td className="truncate">{s.name}</td>
                          <td className="num">{ms(s.exclusiveMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {t.dependencies.length > 0 && (
                    <table className="data" style={{ marginTop: 8 }}>
                      <thead>
                        <tr>
                          <th>Call</th>
                          <th className="num">Calls</th>
                          <th className="num">Errors</th>
                          <th className="num">Network/queue overhead</th>
                        </tr>
                      </thead>
                      <tbody>
                        {t.dependencies.map((d) => (
                          <tr key={`${d.from}-${d.to}`}>
                            <td>
                              {d.from} → {d.to}
                            </td>
                            <td className="num">{d.calls}</td>
                            <td className="num">{d.errors}</td>
                            <td className="num">{ms(d.overheadMs)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </Panel>
              </div>
            </div>
          );
        }}
      </Query>
    </>
  );
}
