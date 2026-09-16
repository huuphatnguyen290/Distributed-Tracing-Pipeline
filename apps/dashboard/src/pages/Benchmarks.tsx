import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { BenchmarkListing } from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import type { Series } from '../components/charts';
import { Badge, Empty, PageHeader, Panel, Query, Stat } from '../components/ui';
import { compact, dateTime, duration, num } from '../format';

/**
 * Benchmark results are JSON artifacts written by the benchmark scripts. The
 * page renders whatever they contain; it never supplies a number itself.
 */
interface SummaryEntry {
  key: string;
  label: string;
  value: number | string | null;
  unit?: string;
}

interface BenchmarkResult {
  benchmark: string;
  title: string;
  description?: string;
  startedAt: string;
  finishedAt?: string;
  environment?: Record<string, unknown>;
  config?: Record<string, unknown>;
  summary: SummaryEntry[];
  series?: { unit?: string; points: Array<Record<string, unknown>> } & {
    keys?: Array<{ key: string; label: string }>;
  };
  notes?: string[];
  passed?: boolean | null;
}

/** Headline metrics the brief asks for, looked up by summary key across the newest results. */
const HEADLINES: Array<{ key: string; label: string }> = [
  { key: 'spansPerHour', label: 'Spans ingested per hour' },
  { key: 'spansPerSecond', label: 'Spans ingested per second' },
  { key: 'kafkaRecordsPerSecond', label: 'Kafka throughput' },
  { key: 'uniquePersistenceRate', label: 'Unique span persistence' },
  { key: 'duplicateRate', label: 'Duplicate rate' },
  { key: 'maxConsumerLag', label: 'Peak consumer lag' },
  { key: 'queryP95Ms', label: 'ClickHouse query p95' },
  { key: 'alertLatencyP95Ms', label: 'Alert delivery p95' },
  { key: 'peakCpuPercent', label: 'Peak CPU' },
  { key: 'peakMemoryMb', label: 'Peak memory' },
];

function summaryOf(listing: BenchmarkListing): SummaryEntry[] {
  return Array.isArray(listing.summary) ? (listing.summary as unknown as SummaryEntry[]) : [];
}

function formatValue(entry: Pick<SummaryEntry, 'value' | 'unit'>): string {
  if (entry.value === null || entry.value === undefined) return '—';
  if (typeof entry.value === 'string') return entry.value;
  const unit = entry.unit ?? '';
  if (unit === '%') return `${num(entry.value, 3)}%`;
  if (unit === 'ratio') return `${num(entry.value * 100, 4)}%`;
  const text = Math.abs(entry.value) >= 10_000 ? compact(entry.value) : num(entry.value, 2);
  return unit ? `${text} ${unit}` : text;
}

function ResultDetail({ name }: { name: string }) {
  const result = useQuery({
    queryKey: ['benchmark', name],
    queryFn: () => api<BenchmarkResult>(`/api/benchmarks/${encodeURIComponent(name)}`),
  });
  return (
    <Query query={result} height={300}>
      {(r) => {
        const keys = r.series?.keys ?? [];
        const slots = Object.values(SERIES);
        const series: Series[] = keys
          .slice(0, slots.length)
          .map((k, i) => ({ key: k.key, label: k.label, color: slots[i]! }));
        return (
          <div className="stack">
            <Panel
              title={`${r.benchmark} · ${r.title}`}
              sub={`${dateTime(r.startedAt)}${r.finishedAt ? ` · ran ${duration(Date.parse(r.finishedAt) - Date.parse(r.startedAt))}` : ''}`}
              actions={
                r.passed === true ? (
                  <Badge tone="ok">passed</Badge>
                ) : r.passed === false ? (
                  <Badge tone="bad">failed</Badge>
                ) : undefined
              }
            >
              {r.description && (
                <p style={{ marginTop: 0, color: 'var(--text-secondary)' }}>{r.description}</p>
              )}
              <div className="stats" style={{ marginBottom: 0 }}>
                {r.summary.map((s) => (
                  <Stat key={s.key} label={s.label} value={formatValue(s)} />
                ))}
              </div>
            </Panel>
            {r.series && series.length > 0 && (
              <Panel title="Over the run" sub={r.series.unit}>
                <TimeSeriesChart
                  data={r.series.points}
                  series={series}
                  format={(v) => compact(v)}
                  height={220}
                />
              </Panel>
            )}
            <div className="grid cols-2">
              {r.config && (
                <Panel title="Configuration" flush>
                  <dl className="kv" style={{ padding: '4px 14px 12px' }}>
                    {Object.entries(r.config).map(([k, v]) => (
                      <KV key={k} k={k} v={v} />
                    ))}
                  </dl>
                </Panel>
              )}
              {r.environment && (
                <Panel title="Environment" flush>
                  <dl className="kv" style={{ padding: '4px 14px 12px' }}>
                    {Object.entries(r.environment).map(([k, v]) => (
                      <KV key={k} k={k} v={v} />
                    ))}
                  </dl>
                </Panel>
              )}
            </div>
            {r.notes && r.notes.length > 0 && (
              <div className="callout">
                {r.notes.map((n, i) => (
                  <div key={i}>{n}</div>
                ))}
              </div>
            )}
          </div>
        );
      }}
    </Query>
  );
}

function KV({ k, v }: { k: string; v: unknown }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
    </>
  );
}

export function BenchmarksPage() {
  const [params, setParams] = useSearchParams();
  const list = useQuery({
    queryKey: ['benchmarks'],
    queryFn: () => api<{ results: BenchmarkListing[] }>('/api/benchmarks'),
  });
  return (
    <>
      <PageHeader
        title="Performance benchmarks"
        description="Results recorded by the benchmark scripts in benchmarks/results. Run them with pnpm benchmark:<name>; nothing on this page is typed in by hand."
      />
      <Query query={list} height={300}>
        {(data) => {
          if (data.results.length === 0)
            return (
              <Panel>
                <Empty>
                  No benchmark results yet. Run <code>pnpm benchmark:ingestion</code> (or any other
                  benchmark) to record one.
                </Empty>
              </Panel>
            );
          const valid = data.results.filter((r) => r.valid);
          const selected = params.get('result') ?? valid[0]?.name;
          const headline = HEADLINES.map((h) => {
            const source = valid.find((r) =>
              summaryOf(r).some((s) => s.key === h.key && s.value !== null),
            );
            const entry = source && summaryOf(source).find((s) => s.key === h.key);
            return { ...h, entry, source };
          }).filter((h) => h.entry);
          return (
            <div className="stack">
              {headline.length > 0 && (
                <div className="stats">
                  {headline.map((h) => (
                    <Stat
                      key={h.key}
                      label={h.label}
                      value={formatValue(h.entry!)}
                      note={`${h.source!.benchmark} · ${dateTime(h.source!.startedAt)}`}
                    />
                  ))}
                </div>
              )}
              <div
                className="grid"
                style={{ gridTemplateColumns: '320px minmax(0, 1fr)', alignItems: 'start' }}
              >
                <Panel title="Runs" flush>
                  <table className="data">
                    <tbody>
                      {data.results.map((r) => (
                        <tr
                          key={r.name}
                          className={`clickable ${r.name === selected ? 'selected' : ''}`}
                          onClick={() =>
                            setParams((p) => {
                              p.set('result', r.name);
                              return p;
                            })
                          }
                        >
                          <td>
                            <b>{r.benchmark ?? '?'}</b> {r.title ?? r.name}
                            <div className="panel-sub">{dateTime(r.startedAt ?? r.modifiedAt)}</div>
                          </td>
                          <td>{!r.valid && <Badge tone="warn">unreadable</Badge>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Panel>
                {selected && <ResultDetail name={selected} />}
              </div>
            </div>
          );
        }}
      </Query>
    </>
  );
}
