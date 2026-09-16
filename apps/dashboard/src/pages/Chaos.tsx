import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../api';
import type { Fault, Incident, RedSeries, SlosResponse, TraceSummary, TrafficRun } from '../api';
import { SERIES, TimeSeriesChart } from '../components/charts';
import {
  Badge,
  Empty,
  ErrorState,
  PageHeader,
  Panel,
  Query,
  SeverityBadge,
  StatusBadge,
} from '../components/ui';
import { ago, burn, ms, num, pct, shortId } from '../format';

const SERVICES = ['api-gateway', 'order-service', 'inventory-service', 'payment-service'];

/** Presets for the scenarios a demo usually walks through; every field stays editable. */
const PRESETS: Array<{ label: string; description: string; fault: Partial<FaultForm> }> = [
  {
    label: 'Payment errors',
    description: '30% of payment calls fail with 503',
    fault: { service: 'payment-service', kind: 'error', probability: 0.3, statusCode: 503 },
  },
  {
    label: 'Slow inventory',
    description: '+400 ms on 50% of inventory calls',
    fault: { service: 'inventory-service', kind: 'latency', probability: 0.5, latencyMs: 400 },
  },
  {
    label: 'Downstream timeouts',
    description: 'payment hangs past the caller deadline',
    fault: { service: 'payment-service', kind: 'timeout', probability: 0.2 },
  },
  {
    label: 'Order service down',
    description: 'every order request answers 503',
    fault: { service: 'order-service', kind: 'unavailable', probability: 1 },
  },
];

interface FaultForm {
  service: string;
  kind: Fault['kind'];
  probability: number;
  latencyMs: number;
  statusCode: number;
  routePrefix: string;
  durationSeconds: number;
}

const DEFAULT_FORM: FaultForm = {
  service: 'payment-service',
  kind: 'error',
  probability: 0.3,
  latencyMs: 400,
  statusCode: 503,
  routePrefix: '',
  durationSeconds: 300,
};

function FaultControls() {
  const client = useQueryClient();
  const [form, setForm] = useState<FaultForm>(DEFAULT_FORM);
  const faults = useQuery({
    queryKey: ['faults'],
    queryFn: () =>
      api<{ faults: Fault[]; unreachable: Array<{ service: string; error: string }> }>(
        '/api/demo/faults',
      ),
    refetchInterval: 5_000,
  });
  const refresh = () => void client.invalidateQueries({ queryKey: ['faults'] });
  const inject = useMutation({
    mutationFn: () =>
      api<Fault>('/api/demo/faults', {
        method: 'POST',
        body: {
          service: form.service,
          kind: form.kind,
          probability: form.probability,
          durationSeconds: form.durationSeconds,
          label: 'dashboard',
          ...(form.kind === 'latency' && { latencyMs: form.latencyMs }),
          ...((form.kind === 'error' || form.kind === 'unavailable') && {
            statusCode: form.statusCode,
          }),
          ...(form.routePrefix && { routePrefix: form.routePrefix }),
        },
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/demo/faults/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const clear = useMutation({
    mutationFn: () => api('/api/demo/faults', { method: 'DELETE' }),
    onSuccess: refresh,
  });

  return (
    <Panel
      title="Inject a fault"
      sub="applied by the service itself, so its spans, metrics and SLOs see a real failure"
    >
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            className="small"
            title={p.description}
            onClick={() => setForm({ ...DEFAULT_FORM, ...p.fault })}
          >
            {p.label}
          </button>
        ))}
      </div>
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          inject.mutate();
        }}
      >
        <label className="field">
          Service
          <select
            value={form.service}
            onChange={(e) => setForm({ ...form, service: e.target.value })}
          >
            {SERVICES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="field">
          Fault
          <select
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value as Fault['kind'] })}
          >
            <option value="error">Error responses</option>
            <option value="latency">Added latency</option>
            <option value="timeout">Hang (timeout)</option>
            <option value="unavailable">Unavailable</option>
          </select>
        </label>
        <label className="field">
          Probability ({pct(form.probability, 0)})
          <input
            type="range"
            min={0.05}
            max={1}
            step={0.05}
            value={form.probability}
            onChange={(e) => setForm({ ...form, probability: Number(e.target.value) })}
          />
        </label>
        {form.kind === 'latency' && (
          <label className="field">
            Latency (ms)
            <input
              type="number"
              min={10}
              max={10_000}
              value={form.latencyMs}
              onChange={(e) => setForm({ ...form, latencyMs: Number(e.target.value) })}
            />
          </label>
        )}
        {(form.kind === 'error' || form.kind === 'unavailable') && (
          <label className="field">
            Status code
            <input
              type="number"
              min={500}
              max={599}
              value={form.statusCode}
              onChange={(e) => setForm({ ...form, statusCode: Number(e.target.value) })}
            />
          </label>
        )}
        <label className="field">
          Route prefix (optional)
          <input
            value={form.routePrefix}
            placeholder="/api/payments"
            onChange={(e) => setForm({ ...form, routePrefix: e.target.value })}
          />
        </label>
        <label className="field">
          Expires after (s)
          <input
            type="number"
            min={10}
            max={3600}
            value={form.durationSeconds}
            onChange={(e) => setForm({ ...form, durationSeconds: Number(e.target.value) })}
          />
        </label>
        <div className="toolbar">
          <button type="submit" className="primary" disabled={inject.isPending}>
            Inject
          </button>
        </div>
      </form>
      {inject.isError && <ErrorState error={inject.error} />}
      <div style={{ marginTop: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <b>Active faults</b>
          <button
            type="button"
            className="danger small"
            onClick={() => clear.mutate()}
            disabled={!faults.data?.faults.length}
          >
            Remove all
          </button>
        </div>
        <Query query={faults} height={60}>
          {(f) =>
            f.faults.length === 0 ? (
              <Empty>No active faults. Every service is behaving normally.</Empty>
            ) : (
              <table className="data">
                <tbody>
                  {f.faults.map((x) => (
                    <tr key={x.id}>
                      <td>{x.service}</td>
                      <td>
                        <Badge tone="bad">{x.kind}</Badge>
                      </td>
                      <td>
                        {pct(x.probability, 0)}
                        {x.kind === 'latency' && ` · +${x.latencyMs} ms`}
                        {(x.kind === 'error' || x.kind === 'unavailable') && ` · ${x.statusCode}`}
                        {x.routePrefix && ` · ${x.routePrefix}`}
                      </td>
                      <td>{x.expiresAt ? `expires ${ago(x.expiresAt)}` : 'no expiry'}</td>
                      <td className="num">
                        <button type="button" className="small" onClick={() => remove.mutate(x.id)}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </Query>
        {faults.data?.unreachable.map((u) => (
          <div key={u.service} className="callout bad" style={{ marginTop: 8 }}>
            {u.service} is unreachable: {u.error}
          </div>
        ))}
      </div>
    </Panel>
  );
}

function TrafficControls() {
  const client = useQueryClient();
  const [rps, setRps] = useState(20);
  const [durationSeconds, setDuration] = useState(120);
  const traffic = useQuery({
    queryKey: ['traffic'],
    queryFn: () =>
      api<{
        running: boolean;
        run: TrafficRun | null;
        limits: { maxRps: number; maxDurationSeconds: number };
      }>('/api/demo/traffic'),
    refetchInterval: 2_000,
  });
  const start = useMutation({
    mutationFn: () =>
      api<TrafficRun>('/api/demo/traffic', { method: 'POST', body: { rps, durationSeconds } }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['traffic'] }),
  });
  const stop = useMutation({
    mutationFn: () => api('/api/demo/traffic', { method: 'DELETE' }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['traffic'] }),
  });
  const run = traffic.data?.run;
  const limits = traffic.data?.limits;
  return (
    <Panel title="Traffic" sub="seeded checkout requests through the gateway">
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          start.mutate();
        }}
      >
        <label className="field">
          Requests per second
          <input
            type="number"
            min={1}
            max={limits?.maxRps ?? 50}
            value={rps}
            onChange={(e) => setRps(Number(e.target.value))}
          />
        </label>
        <label className="field">
          Duration (s)
          <input
            type="number"
            min={5}
            max={limits?.maxDurationSeconds ?? 600}
            value={durationSeconds}
            onChange={(e) => setDuration(Number(e.target.value))}
          />
        </label>
        <div className="toolbar">
          {traffic.data?.running ? (
            <button type="button" className="danger" onClick={() => stop.mutate()}>
              Stop
            </button>
          ) : (
            <button type="submit" className="primary" disabled={start.isPending}>
              Start spike
            </button>
          )}
        </div>
      </form>
      {start.isError && <ErrorState error={start.error} />}
      {traffic.isError && <ErrorState error={traffic.error} />}
      {run && (
        <div style={{ marginTop: 12, display: 'grid', gap: 4 }}>
          <div>
            {traffic.data?.running ? <Badge tone="info">running</Badge> : <Badge>finished</Badge>}{' '}
            {run.rps} req/s for {run.durationSeconds}s · seed{' '}
            <span className="mono">{run.seed}</span>
          </div>
          <div className="panel-sub">
            sent {num(run.sent)} ·{' '}
            {Object.entries(run.responses)
              .sort()
              .map(([code, n]) => `${code}: ${num(n)}`)
              .join(' · ') || 'no responses yet'}
            {run.skipped > 0 && ` · ${num(run.skipped)} skipped (too many in flight)`}
          </div>
        </div>
      )}
      <div className="callout" style={{ marginTop: 12 }}>
        Stopping a container outright is a host operation, so it lives in the chaos scripts rather
        than this page: <code>pnpm chaos stop-service payment-service</code> and{' '}
        <code>pnpm chaos restart-service payment-service</code>.
      </div>
    </Panel>
  );
}

function Impact() {
  const series = useQuery({
    queryKey: ['chaos-series'],
    queryFn: () =>
      api<RedSeries>(
        `/api/metrics/red/series${qs({ range: '10m', service: 'api-gateway', step: 5 })}`,
      ),
    refetchInterval: 5_000,
  });
  const slos = useQuery({
    queryKey: ['slos'],
    queryFn: () => api<SlosResponse>('/api/slos'),
    refetchInterval: 5_000,
  });
  const incidents = useQuery({
    queryKey: ['incidents', 'open-chaos'],
    queryFn: () =>
      api<{ incidents: Incident[] }>(`/api/incidents${qs({ range: '1d', status: 'open' })}`),
    refetchInterval: 5_000,
  });
  const failing = useQuery({
    queryKey: ['chaos-failing'],
    queryFn: () =>
      api<{ traces: TraceSummary[] }>(
        `/api/traces${qs({ range: '5m', status: 'error', limit: 8 })}`,
      ),
    refetchInterval: 5_000,
  });
  const points = (series.data?.points ?? []).map((p) => ({
    ...p,
    availability: p.errorRate === null ? null : 1 - p.errorRate,
  }));

  return (
    <div className="stack">
      <div className="grid cols-2">
        <Panel title="Availability at the gateway" sub="last 10 minutes, 5 s buckets">
          <TimeSeriesChart
            data={points}
            series={[{ key: 'availability', label: 'Availability', color: SERIES[6] }]}
            format={(v) => pct(v)}
            height={170}
            yDomain={['auto', 1]}
          />
        </Panel>
        <Panel title="Request latency" sub="gateway p50 / p99">
          <TimeSeriesChart
            data={points}
            series={[
              { key: 'p50Ms', label: 'p50', color: SERIES[1] },
              { key: 'p99Ms', label: 'p99', color: SERIES[3] },
            ]}
            format={(v) => ms(v)}
            height={170}
          />
        </Panel>
      </div>
      <div className="grid cols-2">
        <Panel title="Burn rate now" sub="5-minute window, per SLO" flush>
          <Query query={slos} height={150}>
            {(s) => (
              <table className="data">
                <tbody>
                  {s.slos.map((x) => {
                    const b = x.windows.find((w) => w.windowMs === 300_000)?.sli.burnRate ?? null;
                    return (
                      <tr key={x.slo.name}>
                        <td>{x.slo.name}</td>
                        <td
                          className="num"
                          style={{ color: (b ?? 0) >= 1 ? '#f07071' : undefined }}
                        >
                          {burn(b)}
                        </td>
                        <td>
                          <StatusBadge status={x.alert.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Query>
        </Panel>
        <Panel title="Incident alerts" sub="open incidents" flush>
          <Query query={incidents} height={150}>
            {(d) =>
              d.incidents.length === 0 ? (
                <Empty>No open incidents.</Empty>
              ) : (
                <table className="data">
                  <tbody>
                    {d.incidents.map((i) => (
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
                        <td>{ago(i.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            }
          </Query>
        </Panel>
      </div>
      <Panel title="Failing traces" sub="errors in the last 5 minutes" flush>
        <Query query={failing} height={120}>
          {(d) =>
            d.traces.length === 0 ? (
              <Empty>No failed traces in the last 5 minutes.</Empty>
            ) : (
              <table className="data">
                <tbody>
                  {d.traces.map((t) => (
                    <tr key={t.traceId}>
                      <td className="mono">
                        <Link to={`/traces/${t.traceId}`}>{shortId(t.traceId, 12)}</Link>
                      </td>
                      <td>{t.rootOperation ?? 'root missing'}</td>
                      <td className="num">{ms(t.durationMs)}</td>
                      <td className="num">{t.rootHttpStatus ?? '—'}</td>
                      <td>{t.services.join(' → ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </Query>
      </Panel>
    </div>
  );
}

export function ChaosPage() {
  return (
    <>
      <PageHeader
        title="Chaos engineering lab"
        description="Break a service on purpose and watch the failure travel: into traces, the gateway's availability, the SLO burn rate and finally an incident notification."
      />
      <div
        className="grid"
        style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr)', alignItems: 'start' }}
      >
        <div className="stack">
          <FaultControls />
          <TrafficControls />
        </div>
        <Impact />
      </div>
    </>
  );
}
