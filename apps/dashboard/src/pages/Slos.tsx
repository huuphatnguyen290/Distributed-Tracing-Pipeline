import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../api';
import type { BurnRateHistory, SloStatus, SlosResponse } from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import type { Series } from '../components/charts';
import {
  Badge,
  BudgetMeter,
  DataStateBadge,
  PageHeader,
  Panel,
  Query,
  RangePicker,
  SeverityBadge,
  Stat,
  StatusBadge,
} from '../components/ui';
import { ago, burn, compact, duration, num, pct, seconds } from '../format';

/** Windows plotted on the burn-rate chart: the short and long sides of the alert rules. */
const PLOTTED_WINDOWS: Array<{ seconds: number; label: string; color: string }> = [
  { seconds: 300, label: '5m', color: SERIES[1] },
  { seconds: 3600, label: '1h', color: SERIES[2] },
  { seconds: 21600, label: '6h', color: SERIES[3] },
];

function sloTitle(s: SloStatus['slo']): string {
  return s.type === 'latency'
    ? `${pct(s.objective)} under ${s.thresholdMs} ms`
    : `${pct(s.objective)} succeed`;
}

function SloCard({
  s,
  selected,
  onSelect,
}: {
  s: SloStatus;
  selected: boolean;
  onSelect: () => void;
}) {
  const fiveMin = s.windows.find((w) => w.windowMs === 300_000);
  return (
    <button
      type="button"
      onClick={onSelect}
      className="panel"
      style={{
        textAlign: 'left',
        padding: 12,
        borderColor: selected ? 'var(--accent)' : undefined,
        background: selected ? 'var(--surface-2)' : undefined,
        display: 'grid',
        gap: 6,
      }}
      aria-pressed={selected}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <b>{s.slo.name}</b>
        <StatusBadge status={s.alert.status} />
      </div>
      <div className="panel-sub">
        {s.slo.service} {s.slo.route ?? ''} · {sloTitle(s.slo)}
      </div>
      <BudgetMeter remaining={s.budget.remaining} />
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 12,
          color: 'var(--text-secondary)',
        }}
      >
        <span>budget left {pct(s.budget.remaining)}</span>
        <span>5m burn {burn(fiveMin?.sli.burnRate)}</span>
      </div>
    </button>
  );
}

function SloDetail({ s, freshness }: { s: SloStatus; freshness: SlosResponse['freshness'] }) {
  const [range, setRange] = useState('6h');
  const history = useQuery({
    queryKey: ['burn-rate', s.slo.name, range],
    queryFn: () =>
      api<BurnRateHistory>(`/api/slos/${encodeURIComponent(s.slo.name)}/burn-rate${qs({ range })}`),
    refetchInterval: 15_000,
  });
  const period = s.windows.find((w) => w.windowMs === s.slo.period);
  const fiveMin = s.windows.find((w) => w.windowMs === 300_000);
  const oneHour = s.windows.find((w) => w.windowMs === 3_600_000);
  const violations = s.rules.filter((r) => r.satisfied);
  const projectionMs = s.budget.projection?.remainingMs;

  // Pivot per-window series into one row per timestamp for the chart.
  const rows = new Map<string, Record<string, unknown>>();
  for (const w of history.data?.windows ?? []) {
    const plotted = PLOTTED_WINDOWS.find((p) => p.seconds === w.windowSeconds);
    if (!plotted) continue;
    for (const p of w.points) {
      const row = rows.get(p.time) ?? { time: p.time };
      row[plotted.label] = p.burnRate;
      rows.set(p.time, row);
    }
  }
  const series: Series[] = PLOTTED_WINDOWS.map((p) => ({
    key: p.label,
    label: `${p.label} window`,
    color: p.color,
  }));
  const fastest = s.rules.find((r) => r.ruleId !== 'fast-burn' && r.severity === 'critical');

  return (
    <div className="stack">
      <div className="stats">
        <Stat
          label="Objective"
          value={pct(s.slo.objective)}
          note={
            s.slo.type === 'latency'
              ? `requests under ${s.slo.thresholdMs} ms`
              : 'requests that succeed'
          }
        />
        <Stat
          label={s.slo.type === 'latency' ? 'Latency compliance' : 'Actual availability'}
          value={pct(period?.sli.availability)}
          note={`over ${s.budget.partialPeriod ? 'the data so far' : 'the period'}`}
        />
        <Stat
          label="Error budget left"
          value={pct(s.budget.remaining)}
          note={`${num(s.budget.badRequests)} bad of ${num(s.budget.allowedBadRequests, 1)} allowed`}
        />
        <Stat
          label="Burn rate (5m / 1h)"
          value={`${burn(fiveMin?.sli.burnRate)} / ${burn(oneHour?.sli.burnRate)}`}
          note="1× spends the budget exactly over the period"
        />
        <Stat
          label="Measurement period"
          value={duration(s.slo.period)}
          note={
            s.budget.partialPeriod
              ? `${pct(s.budget.periodCoverage)} covered by data`
              : 'fully covered'
          }
        />
        <Stat
          label="Budget exhausted in"
          value={
            projectionMs === null || projectionMs === undefined
              ? '—'
              : projectionMs === 0
                ? 'exhausted'
                : duration(projectionMs)
          }
          note="projection at current burn"
          title={s.budget.projection?.assumptions}
        />
        <Stat
          label="Active violations"
          value={num(violations.length)}
          note={violations.map((v) => v.ruleId).join(', ') || 'no rule satisfied'}
        />
        <Stat
          label="Data freshness"
          value={seconds(freshness?.stalenessSeconds)}
          note={`evaluated ${ago(s.evaluatedAt)}`}
        />
      </div>

      {s.budget.partialPeriod && (
        <div className="callout">
          This environment has data since{' '}
          {s.budget.dataSince ? new Date(s.budget.dataSince).toLocaleString() : 'recently'}, so the
          budget covers {pct(s.budget.periodCoverage)} of the {duration(s.slo.period)} period.
          Long-window figures describe only that span, which is why a fresh environment can show a
          large burn after a short incident.
        </div>
      )}

      <Panel
        title="Burn-rate history"
        sub="as the engine computed it at each evaluation"
        actions={
          <RangePicker value={range} onChange={setRange} options={['1h', '6h', '24h', '7d']} />
        }
      >
        <Query query={history} height={220}>
          {() => (
            <TimeSeriesChart
              data={[...rows.values()].sort((a, b) => String(a.time).localeCompare(String(b.time)))}
              series={series}
              format={(v) => burn(v)}
              height={220}
              {...(fastest && {
                reference: {
                  value: fastest.burnRateThreshold,
                  label: `critical ${burn(fastest.burnRateThreshold)}`,
                },
              })}
              empty="No evaluations recorded in this range."
            />
          )}
        </Query>
      </Panel>

      <div className="grid cols-2">
        <Panel
          title="Sliding windows"
          sub="the same SLI over every window the engine evaluates"
          flush
        >
          <table className="data">
            <thead>
              <tr>
                <th>Window</th>
                <th className="num">Requests</th>
                <th className="num">Bad</th>
                <th className="num">{s.slo.type === 'latency' ? 'Compliance' : 'Availability'}</th>
                <th className="num">Burn rate</th>
                <th>Data</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {s.windows.map((w) => (
                <tr key={w.label}>
                  <td>{w.label}</td>
                  <td className="num">{compact(w.sli.eligible)}</td>
                  <td className="num">{compact(w.sli.bad)}</td>
                  <td className="num">{pct(w.sli.availability)}</td>
                  <td
                    className="num"
                    style={{ color: (w.sli.burnRate ?? 0) >= 1 ? '#f07071' : undefined }}
                  >
                    {burn(w.sli.burnRate)}
                  </td>
                  <td>
                    <DataStateBadge state={w.sli.state} />
                  </td>
                  <td className="panel-sub">{w.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel
          title="Alert rules"
          sub="a rule fires only when both of its windows burn above the threshold"
          flush
        >
          <table className="data">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Severity</th>
                <th className="num">Threshold</th>
                <th className="num">Long</th>
                <th className="num">Short</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {s.rules.map((r) => (
                <tr key={r.ruleId}>
                  <td className="mono">{r.ruleId}</td>
                  <td>
                    <SeverityBadge severity={r.severity} />
                  </td>
                  <td className="num">{burn(r.burnRateThreshold)}</td>
                  <td className="num">{r.longWindowMs === null ? 'n/a' : burn(r.longBurnRate)}</td>
                  <td className="num">{burn(r.shortBurnRate)}</td>
                  <td>
                    {r.satisfied ? (
                      <Badge tone="bad">violating</Badge>
                    ) : r.dataState !== 'ok' ? (
                      <DataStateBadge state={r.dataState} />
                    ) : (
                      <Badge tone="ok">within budget</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.alert.incidentId && (
            <div style={{ padding: '10px 14px' }}>
              Current incident:{' '}
              <Link to={`/incidents/${encodeURIComponent(s.alert.incidentId)}`}>
                {s.alert.incidentId}
              </Link>{' '}
              · <StatusBadge status={s.alert.status} /> · peak burn {burn(s.alert.peakBurnRate)}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

export function SlosPage() {
  const [params, setParams] = useSearchParams();
  const slos = useQuery({
    queryKey: ['slos'],
    queryFn: () => api<SlosResponse>('/api/slos'),
    refetchInterval: 5_000,
  });
  return (
    <>
      <PageHeader
        title="SLOs and error budgets"
        description="Request-based SLIs from ClickHouse, evaluated by the SLO engine every few seconds over sliding windows from 30 seconds to 30 days."
      />
      <Query query={slos} height={400}>
        {(data) => {
          const name = params.get('slo') ?? data.slos[0]?.slo.name;
          const selected = data.slos.find((s) => s.slo.name === name);
          return (
            <div
              className="grid"
              style={{ gridTemplateColumns: '300px minmax(0, 1fr)', alignItems: 'start' }}
            >
              <div className="stack">
                {data.slos.map((s) => (
                  <SloCard
                    key={s.slo.name}
                    s={s}
                    selected={s.slo.name === name}
                    onSelect={() =>
                      setParams((p) => {
                        p.set('slo', s.slo.name);
                        return p;
                      })
                    }
                  />
                ))}
                <div className="panel" style={{ padding: 12 }}>
                  <div className="panel-sub">Pipeline telemetry alert</div>
                  <StatusBadge status={data.telemetryAlert.status} />
                </div>
              </div>
              {selected && <SloDetail s={selected} freshness={data.freshness} />}
            </div>
          );
        }}
      </Query>
    </>
  );
}
