import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { PipelineStatus, ServiceSummary, ThroughputPoint } from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import { Badge, PageHeader, Panel, Query, Stat } from '../components/ui';
import { ago, compact, num, rate, seconds } from '../format';

function Stage(props: { title: string; up?: boolean | undefined; children: ReactNode }) {
  return (
    <div className="flow-stage">
      <h3>
        <span
          className={`dot ${props.up === undefined ? '' : props.up ? 'ok' : 'bad'}`}
          aria-label={props.up === false ? 'down' : 'up'}
        />
        {props.title}
      </h3>
      {props.children}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

interface PartitionState {
  partition?: number;
  pending?: number;
  committed?: number | string;
  [key: string]: unknown;
}

export function PipelinePage() {
  const status = useQuery({
    queryKey: ['pipeline-status'],
    queryFn: () => api<PipelineStatus>('/api/pipeline/status'),
    refetchInterval: 5_000,
  });
  const throughput = useQuery({
    queryKey: ['pipeline-throughput'],
    queryFn: () => api<{ points: ThroughputPoint[] }>('/api/pipeline/throughput'),
    refetchInterval: 5_000,
  });
  const services = useQuery({
    queryKey: ['services', '5m'],
    queryFn: () => api<{ services: ServiceSummary[] }>('/api/services?range=5m'),
    refetchInterval: 30_000,
  });
  const lag = useQuery({
    queryKey: ['consumer-lag'],
    queryFn: () =>
      api<{ points: Array<{ time: string; lag: number | null; buffered: number | null }> }>(
        '/api/pipeline/consumer-lag',
      ),
    refetchInterval: 5_000,
  });

  return (
    <>
      <PageHeader
        title="Telemetry pipeline"
        description="Every figure here is scraped from the components' own Prometheus endpoints (rates over the last minute) or counted in ClickHouse. Counters reset when a component restarts."
      />
      <Query query={status} height={420}>
        {(s) => {
          const queueFill =
            s.collector.queueSize !== null && s.collector.queueCapacity
              ? s.collector.queueSize / s.collector.queueCapacity
              : null;
          const partitions = s.consumer.instances.flatMap((i) => {
            const parts = (
              i.status as { partitions?: PartitionState[] | Record<string, PartitionState> }
            ).partitions;
            return Array.isArray(parts)
              ? parts
              : parts
                ? Object.entries(parts).map(([partition, p]) => ({
                    ...p,
                    partition: Number(partition),
                  }))
                : [];
          });
          return (
            <div className="stack">
              <Panel title="Flow" sub={`sampled ${ago(s.sampledAt)}`}>
                <div className="flow">
                  <Stage title="OpenTelemetry SDK">
                    <Metric label="spans sent" value={rate(s.collector.acceptedPerSecond)} />
                    <Metric
                      label="services reporting"
                      value={num(services.data?.services.length)}
                    />
                  </Stage>
                  <Stage title="Collector" up={s.components.collector}>
                    <Metric label="accepted" value={rate(s.collector.acceptedPerSecond)} />
                    <Metric label="exported" value={rate(s.collector.exportedPerSecond)} />
                    <Metric
                      label="queue"
                      value={`${num(s.collector.queueSize)} / ${compact(s.collector.queueCapacity)}`}
                    />
                    <Metric label="refused" value={rate(s.collector.refusedPerSecond)} />
                  </Stage>
                  <Stage title="Kafka partitions" up={s.components.consumer}>
                    <Metric label="records in" value={rate(s.consumer.recordsPerSecond)} />
                    <Metric label="partitions" value={partitions.length || '—'} />
                    <Metric label="lag" value={num(s.consumer.lag)} />
                  </Stage>
                  <Stage title="Consumer group" up={s.components.consumer}>
                    <Metric label="decoded" value={rate(s.consumer.decodedPerSecond)} />
                    <Metric label="buffered" value={num(s.consumer.bufferedSpans)} />
                    <Metric
                      label="state"
                      value={
                        s.consumer.storageDegraded ? (
                          <Badge tone="bad">degraded</Badge>
                        ) : s.consumer.paused ? (
                          <Badge tone="warn">paused</Badge>
                        ) : (
                          <Badge tone="ok">flowing</Badge>
                        )
                      }
                    />
                  </Stage>
                  <Stage title="ClickHouse" up={s.storage !== null}>
                    <Metric label="persisted" value={rate(s.consumer.persistedPerSecond)} />
                    <Metric
                      label="ingest p99"
                      value={seconds(s.consumer.ingestLatencyP99Seconds)}
                    />
                    <Metric label="newest span" value={seconds(s.storage?.stalenessSeconds)} />
                  </Stage>
                  <Stage title="SLO engine" up={s.components['slo-engine']}>
                    <Metric
                      label="last run"
                      value={s.sloEngine.lastSuccess ? ago(s.sloEngine.lastSuccess * 1000) : '—'}
                    />
                    <Metric label="outbox" value={num(s.sloEngine.outbox)} />
                    <Metric label="alerts sent" value={rate(s.alerts.deliveredPerSecond, '/s')} />
                  </Stage>
                </div>
              </Panel>

              <div className="stats">
                <Stat
                  label="Spans exported"
                  value={compact(s.totals.spansExported)}
                  note="by the collector to Kafka"
                />
                <Stat
                  label="Kafka records"
                  value={rate(s.consumer.recordsPerSecond)}
                  note={`${compact(s.totals.recordsReceived)} received`}
                />
                <Stat
                  label="Decoded spans"
                  value={rate(s.consumer.decodedPerSecond)}
                  note={`${compact(s.totals.spansDecoded)} decoded`}
                />
                <Stat
                  label="Unique spans stored"
                  value={compact(s.stored?.uniqueSpans)}
                  note={
                    s.stored
                      ? `started in last ${s.stored.windowSeconds / 60} min`
                      : 'ClickHouse unavailable'
                  }
                />
                <Stat
                  label="Collector queue"
                  value={num(s.collector.queueSize)}
                  note={
                    queueFill === null ? undefined : `${(queueFill * 100).toFixed(1)}% of capacity`
                  }
                />
                <Stat
                  label="Consumer lag"
                  value={num(s.consumer.lag)}
                  note="records behind, all partitions"
                />
                <Stat
                  label="Failed inserts"
                  value={num(s.totals.insertFailures)}
                  note={`${rate(s.consumer.insertFailuresPerSecond)} now`}
                />
                <Stat
                  label="Insert retries"
                  value={num(s.totals.insertRetries)}
                  note="failed + bisected batches"
                />
                <Stat
                  label="Duplicates"
                  value={num(
                    (s.totals.duplicatesInBatch ?? 0) + (s.totals.redeliveredSkipped ?? 0),
                  )}
                  note={`${num(s.stored?.duplicateRows)} unmerged rows in ClickHouse`}
                />
                <Stat
                  label="Dropped / rejected"
                  value={num((s.totals.spansRejected ?? 0) + (s.totals.spansRefused ?? 0))}
                  note={`${num(s.totals.spansDeadLettered)} records dead-lettered`}
                />
                <Stat
                  label="End-to-end latency"
                  value={seconds(s.consumer.ingestLatencyP50Seconds)}
                  note={`p50 span end → stored · p99 ${seconds(s.consumer.ingestLatencyP99Seconds)}`}
                />
              </div>
            </div>
          );
        }}
      </Query>

      <div className="grid cols-2" style={{ marginTop: 14 }}>
        <Panel title="Throughput by stage" sub="spans per second between metric samples">
          <Query query={throughput} height={220}>
            {(t) => (
              <TimeSeriesChart
                data={t.points}
                series={[
                  { key: 'accepted', label: 'Collector accepted', color: SERIES[1] },
                  { key: 'consumed', label: 'Decoded', color: SERIES[2] },
                  { key: 'persisted', label: 'Persisted', color: SERIES[3] },
                ]}
                format={(v) => compact(v)}
                height={220}
                empty="Waiting for two metric samples…"
              />
            )}
          </Query>
        </Panel>
        <Panel title="Consumer lag" sub="records between committed offset and log end">
          <Query query={lag} height={220}>
            {(l) => (
              <TimeSeriesChart
                data={l.points}
                series={[{ key: 'lag', label: 'Lag (records)', color: SERIES[4] }]}
                format={(v) => compact(v)}
                height={220}
              />
            )}
          </Query>
        </Panel>
        <Panel
          title="Rejected and dead-lettered"
          sub="spans per second that did not reach ClickHouse"
        >
          <Query query={throughput} height={180}>
            {(t) => (
              <TimeSeriesChart
                data={t.points}
                series={[
                  { key: 'rejected', label: 'Rejected', color: SERIES[5] },
                  { key: 'deadLettered', label: 'Dead-lettered', color: SERIES[2] },
                ]}
                format={(v) => compact(v)}
                height={180}
                empty="Nothing rejected since sampling started."
              />
            )}
          </Query>
        </Panel>
        <Panel title="Consumer instances" flush>
          <Query query={status} height={180}>
            {(s) => (
              <table className="data">
                <thead>
                  <tr>
                    <th>Instance</th>
                    <th>Last persist</th>
                    <th className="num">Pending records</th>
                    <th>Last error</th>
                  </tr>
                </thead>
                <tbody>
                  {s.consumer.instances.map((i) => {
                    const st = i.status as {
                      lastPersistAt?: string | null;
                      pendingRecords?: number;
                      lastError?: string | null;
                      error?: string;
                    };
                    return (
                      <tr key={i.url}>
                        <td className="mono">{i.url}</td>
                        <td>
                          {st.error ? (
                            <Badge tone="bad">unreachable</Badge>
                          ) : (
                            ago(st.lastPersistAt ?? null)
                          )}
                        </td>
                        <td className="num">{num(st.pendingRecords)}</td>
                        <td className="truncate" title={st.lastError ?? st.error ?? ''}>
                          {st.lastError ?? st.error ?? '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Query>
        </Panel>
      </div>
    </>
  );
}
