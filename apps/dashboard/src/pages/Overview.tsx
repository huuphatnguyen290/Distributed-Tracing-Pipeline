import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api';
import type { Overview, PipelineStatus, ThroughputPoint } from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import {
  Badge,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Panel,
  Query,
  RangePicker,
  SeverityBadge,
  Stat,
  StatusBadge,
  useRange,
} from '../components/ui';
import { ago, compact, healthOf, ms, num, pct, rate, seconds } from '../format';

export function OverviewPage() {
  const [range, setRange] = useRange('15m');
  const overview = useQuery({
    queryKey: ['overview', range],
    queryFn: () => api<Overview>(`/api/overview${qs({ range })}`),
    refetchInterval: 10_000,
  });
  const pipeline = useQuery({
    queryKey: ['pipeline-status'],
    queryFn: () => api<PipelineStatus>('/api/pipeline/status'),
    refetchInterval: 5_000,
  });
  const throughput = useQuery({
    queryKey: ['pipeline-throughput'],
    queryFn: () => api<{ points: ThroughputPoint[] }>('/api/pipeline/throughput'),
    refetchInterval: 5_000,
  });

  const o = overview.data;
  const p = pipeline.data;
  const traffic = o?.traffic;
  const activeServices = o?.services?.filter(
    (s) => s.stalenessSeconds !== null && s.stalenessSeconds < 120,
  ).length;
  const points = (o?.series?.points ?? []).map((pt) => ({
    ...pt,
    availability: pt.errorRate === null ? null : 1 - pt.errorRate,
  }));

  return (
    <>
      <PageHeader
        title="Infrastructure overview"
        description="Requests entering through the API gateway, measured from their server spans in ClickHouse, and the health of the pipeline carrying them."
        actions={<RangePicker value={range} onChange={setRange} />}
      />
      {overview.isError && <ErrorState error={overview.error} />}
      {o && Object.keys(o.errors).length > 0 && (
        <div className="callout warn" style={{ marginBottom: 14 }}>
          Partially available:{' '}
          {Object.entries(o.errors)
            .map(([k, v]) => `${k} (${v})`)
            .join(', ')}
        </div>
      )}
      <div className="stats">
        <Stat
          label="Active services"
          value={activeServices === undefined ? '…' : num(activeServices)}
          note={o?.services ? `${o.services.length} seen in range` : undefined}
        />
        <Stat
          label="Incoming requests"
          value={rate(traffic?.requestsPerSecond)}
          note={`${compact(traffic?.requests)} in ${range}`}
        />
        <Stat
          label="Spans ingested"
          value={rate(p?.consumer.persistedPerSecond)}
          note="persisted to ClickHouse, last 60 s"
        />
        <Stat
          label="Total spans ingested"
          value={compact(p?.totals.spansPersisted)}
          note="since the consumer started"
        />
        <Stat label="Average latency" value={ms(traffic?.avgMs)} note="gateway requests" />
        <Stat label="p99 latency" value={ms(traffic?.p99Ms)} note={`p95 ${ms(traffic?.p95Ms)}`} />
        <Stat
          label="Availability"
          value={pct(
            traffic?.errorRate === null || traffic?.errorRate === undefined
              ? null
              : 1 - traffic.errorRate,
          )}
          note={`${compact(traffic?.errors)} failed requests`}
        />
        <Stat
          label="Active incidents"
          value={o?.openIncidents ? num(o.openIncidents.length) : '…'}
          note={
            o?.openIncidents?.some((i) => i.severity === 'critical')
              ? 'includes critical'
              : undefined
          }
        />
        <Stat
          label="Kafka consumer lag"
          value={
            p?.consumer.lag === null || p?.consumer.lag === undefined ? '—' : num(p.consumer.lag)
          }
          note={`ingest p99 ${seconds(p?.consumer.ingestLatencyP99Seconds)}`}
        />
      </div>

      <div className="grid cols-2">
        <Panel title="Request throughput" sub="requests per second at the gateway">
          {overview.isPending ? (
            <Loading height={200} />
          ) : (
            <TimeSeriesChart
              data={points}
              series={[{ key: 'requestsPerSecond', label: 'Requests/s', color: SERIES[1] }]}
              format={(v) => compact(v)}
            />
          )}
        </Panel>
        <Panel title="Error rate" sub="failed requests / all requests, per bucket">
          {overview.isPending ? (
            <Loading height={200} />
          ) : (
            <TimeSeriesChart
              data={points}
              series={[{ key: 'errorRate', label: 'Error rate', color: SERIES[2] }]}
              format={(v) => pct(v)}
            />
          )}
        </Panel>
        <Panel title="Latency percentiles" sub="gateway server spans">
          {overview.isPending ? (
            <Loading height={200} />
          ) : (
            <TimeSeriesChart
              data={points}
              series={[
                { key: 'p50Ms', label: 'p50', color: SERIES[1] },
                { key: 'p95Ms', label: 'p95', color: SERIES[2] },
                { key: 'p99Ms', label: 'p99', color: SERIES[3] },
              ]}
              format={(v) => ms(v)}
            />
          )}
        </Panel>
        <Panel
          title="Span ingestion throughput"
          sub="spans per second, sampled from collector and consumer metrics"
        >
          <Query query={throughput} height={200}>
            {(t) => (
              <TimeSeriesChart
                data={t.points}
                series={[
                  { key: 'accepted', label: 'Collector accepted', color: SERIES[1] },
                  { key: 'persisted', label: 'Persisted', color: SERIES[3] },
                ]}
                format={(v) => compact(v)}
                empty="Waiting for two metric samples…"
              />
            )}
          </Query>
        </Panel>
        <Panel
          title="Availability history"
          sub="share of gateway requests that succeeded, per bucket"
        >
          {overview.isPending ? (
            <Loading height={200} />
          ) : (
            <TimeSeriesChart
              data={points}
              series={[{ key: 'availability', label: 'Availability', color: SERIES[6] }]}
              format={(v) => pct(v)}
              yDomain={['auto', 1]}
            />
          )}
        </Panel>
        <Panel title="Services" sub="from server spans in range" flush>
          {o?.services && o.services.length === 0 && <Empty>No telemetry in this range.</Empty>}
          {o?.services && o.services.length > 0 && (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Service</th>
                    <th className="num">Requests</th>
                    <th className="num">Error rate</th>
                    <th className="num">p99</th>
                    <th className="num">Last span</th>
                  </tr>
                </thead>
                <tbody>
                  {o.services.map((s) => {
                    const health = healthOf(s.errorRate, s.stalenessSeconds);
                    return (
                      <tr key={s.service}>
                        <td>
                          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                            <span
                              className={`dot ${health === 'unknown' ? '' : health}`}
                              aria-label={health}
                            />
                            <Link to={`/service-map?service=${encodeURIComponent(s.service)}`}>
                              {s.service}
                            </Link>
                          </span>
                        </td>
                        <td className="num">{compact(s.requests)}</td>
                        <td className="num">{pct(s.errorRate)}</td>
                        <td className="num">{ms(s.p99Ms)}</td>
                        <td className="num">
                          {s.stalenessSeconds === null ? '—' : `${num(s.stalenessSeconds)} s ago`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <div className="grid cols-2" style={{ marginTop: 14 }}>
        <Panel title="Open incidents" actions={<Link to="/incidents">All incidents</Link>} flush>
          {o?.openIncidents && o.openIncidents.length === 0 && <Empty>No open incidents.</Empty>}
          {o?.openIncidents && o.openIncidents.length > 0 && (
            <table className="data">
              <tbody>
                {o.openIncidents.slice(0, 6).map((i) => (
                  <tr key={i.incidentId}>
                    <td>
                      <SeverityBadge severity={i.severity} />
                    </td>
                    <td>
                      <Link to={`/incidents/${encodeURIComponent(i.incidentId)}`}>
                        {i.slo || i.alertKey}
                      </Link>
                    </td>
                    <td>
                      <StatusBadge status={i.status} />
                    </td>
                    <td className="num">{ago(i.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Error budgets" actions={<Link to="/slos">SLO details</Link>} flush>
          {o?.slos === null && <Empty>SLO engine unavailable.</Empty>}
          {o?.slos && (
            <table className="data">
              <thead>
                <tr>
                  <th>SLO</th>
                  <th className="num">Objective</th>
                  <th className="num">Budget left</th>
                  <th>Alert</th>
                </tr>
              </thead>
              <tbody>
                {o.slos.map((s) => (
                  <tr key={s.name}>
                    <td>{s.name}</td>
                    <td className="num">{pct(s.objective)}</td>
                    <td className="num">
                      {pct(s.budget.remaining)}
                      {s.budget.partialPeriod && (
                        <Badge plain title="The stack has not been running for a full SLO period">
                          partial
                        </Badge>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={s.alert.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </>
  );
}
