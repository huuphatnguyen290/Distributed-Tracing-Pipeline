import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../api';
import type { Incident, IncidentDetail, SlosResponse } from '../api';
import {
  Badge,
  Empty,
  ErrorState,
  PageHeader,
  Panel,
  Query,
  RangePicker,
  SeverityBadge,
  Stat,
  StatusBadge,
  useRange,
} from '../components/ui';
import { ago, burn, dateTime, duration, ms, shortId } from '../format';

function currentBurn(incident: Incident, slos: SlosResponse | undefined): number | null {
  const slo = slos?.slos.find((s) => s.slo.name === incident.slo);
  if (!slo || slo.alert.incidentId !== incident.incidentId) return null;
  return slo.windows.find((w) => w.windowMs === 300_000)?.sli.burnRate ?? null;
}

function NotificationStatus({ detail }: { detail: IncidentDetail }) {
  const delivered = detail.deliveries.filter((d) => d.outcome === 'delivered');
  const failed = detail.deliveries.filter((d) => d.outcome !== 'delivered');
  if (detail.deliveries.length === 0) {
    const unpublished = detail.events.filter((e) => e.notify && !e.publishedAt).length;
    return unpublished ? <Badge tone="warn">{unpublished} queued</Badge> : <Badge>none sent</Badge>;
  }
  return (
    <>
      <Badge tone="ok">{delivered.length} delivered</Badge>{' '}
      {failed.length > 0 && <Badge tone="bad">{failed.length} failed attempts</Badge>}
    </>
  );
}

function IncidentView({
  incidentId,
  slos,
}: {
  incidentId: string;
  slos: SlosResponse | undefined;
}) {
  const client = useQueryClient();
  const [by, setBy] = useState('');
  const detail = useQuery({
    queryKey: ['incident', incidentId],
    queryFn: () => api<IncidentDetail>(`/api/incidents/${encodeURIComponent(incidentId)}`),
    refetchInterval: 5_000,
  });
  const acknowledge = useMutation({
    mutationFn: () =>
      api(`/api/incidents/${encodeURIComponent(incidentId)}/acknowledge`, {
        method: 'POST',
        body: { by: by.trim() || 'dashboard' },
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['incident', incidentId] });
      void client.invalidateQueries({ queryKey: ['incidents'] });
    },
  });

  return (
    <Query query={detail} height={400}>
      {(d) => {
        const i = d.incident;
        const firstNotified = d.deliveries.find((x) => x.outcome === 'delivered');
        const canAck = i.status === 'FIRING';
        return (
          <div className="stack">
            <Panel
              title={i.summary || i.incidentId}
              sub={<span className="mono">{i.incidentId}</span>}
              actions={
                canAck && (
                  <form
                    className="toolbar"
                    onSubmit={(e) => {
                      e.preventDefault();
                      acknowledge.mutate();
                    }}
                  >
                    <input
                      placeholder="your name"
                      value={by}
                      onChange={(e) => setBy(e.target.value)}
                      aria-label="Acknowledged by"
                      style={{ width: 130 }}
                    />
                    <button type="submit" className="primary" disabled={acknowledge.isPending}>
                      Acknowledge
                    </button>
                  </form>
                )
              }
            >
              {acknowledge.isError && <ErrorState error={acknowledge.error} />}
              <div className="stats" style={{ marginBottom: 0 }}>
                <Stat label="Severity" value={<SeverityBadge severity={i.severity} />} />
                <Stat
                  label="Status"
                  value={<StatusBadge status={i.status} />}
                  note={i.acknowledgedBy ? `ack by ${i.acknowledgedBy}` : undefined}
                />
                <Stat
                  label="Affected service"
                  value={<span style={{ fontSize: 15 }}>{i.service || 'pipeline'}</span>}
                  note={i.slo}
                />
                <Stat
                  label="Burn rate"
                  value={burn(currentBurn(i, slos))}
                  note={`peak ${burn(i.peakBurnRate)}`}
                />
                <Stat
                  label="Detection time"
                  value={duration(Date.parse(i.createdAt) - Date.parse(i.conditionStartedAt))}
                  note="condition start → incident"
                />
                <Stat
                  label="Notified after"
                  value={
                    firstNotified
                      ? duration(
                          Date.parse(firstNotified.attemptedAt) - Date.parse(i.conditionStartedAt),
                        )
                      : '—'
                  }
                  note={<NotificationStatus detail={d} />}
                />
                <Stat
                  label="Acknowledged"
                  value={
                    i.acknowledgedAt
                      ? duration(Date.parse(i.acknowledgedAt) - Date.parse(i.createdAt))
                      : '—'
                  }
                  note={i.acknowledgedAt ? dateTime(i.acknowledgedAt) : 'not yet'}
                />
                <Stat
                  label="Recovery time"
                  value={
                    i.resolvedAt
                      ? duration(Date.parse(i.resolvedAt) - Date.parse(i.createdAt))
                      : '—'
                  }
                  note={
                    i.resolvedAt
                      ? dateTime(i.resolvedAt)
                      : `open for ${duration(Date.now() - Date.parse(i.createdAt))}`
                  }
                />
              </div>
            </Panel>
            <div className="grid cols-2">
              <Panel title="Timeline" sub="every transition the engine recorded" flush>
                <table className="data">
                  <tbody>
                    <tr>
                      <td>{dateTime(i.conditionStartedAt)}</td>
                      <td>condition started</td>
                      <td />
                    </tr>
                    {d.events.map((e) => (
                      <tr key={e.eventId}>
                        <td>{dateTime(e.at)}</td>
                        <td>
                          <b>{e.type.toLowerCase()}</b>{' '}
                          {e.severity && <SeverityBadge severity={e.severity} />}
                        </td>
                        <td className="panel-sub">
                          {e.notify
                            ? e.publishedAt
                              ? `published ${ms(Date.parse(e.publishedAt) - Date.parse(e.at))} later`
                              : 'not yet published'
                            : 'no notification'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Panel>
              <Panel title="Notifications" sub="delivery attempts by the alert service" flush>
                {d.deliveries.length === 0 ? (
                  <Empty>No delivery attempts recorded.</Empty>
                ) : (
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Channel</th>
                        <th>Event</th>
                        <th className="num">Attempt</th>
                        <th>Outcome</th>
                        <th>At</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.deliveries.map((x) => (
                        <tr key={`${x.eventId}-${x.channel}-${x.attempt}`}>
                          <td>{x.channel}</td>
                          <td className="mono truncate" title={x.eventId}>
                            {x.eventId.split(':').slice(-2).join(':')}
                          </td>
                          <td className="num">{x.attempt}</td>
                          <td>
                            {x.outcome === 'delivered' ? (
                              <Badge tone="ok">delivered</Badge>
                            ) : (
                              <Badge tone="bad" title={x.error ?? ''}>
                                {x.outcome}
                              </Badge>
                            )}
                          </td>
                          <td>{dateTime(x.attemptedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Panel>
            </div>
            <Panel
              title="Related traces"
              sub={`failed requests through ${i.service || 'the pipeline'} during the incident`}
              flush
            >
              {d.relatedTraces.length === 0 ? (
                <Empty>No failed traces in the incident window.</Empty>
              ) : (
                <table className="data">
                  <tbody>
                    {d.relatedTraces.map((t) => (
                      <tr key={t.traceId}>
                        <td className="mono">
                          <Link to={`/traces/${t.traceId}`}>{shortId(t.traceId, 12)}</Link>
                        </td>
                        <td>{t.rootOperation ?? 'root missing'}</td>
                        <td className="num">{ms(t.durationMs)}</td>
                        <td className="num">{t.rootHttpStatus ?? '—'}</td>
                        <td>{dateTime(t.startTime)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
          </div>
        );
      }}
    </Query>
  );
}

export function IncidentsPage() {
  const { incidentId } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [range, setRange] = useRange('7d');
  const status = params.get('status') ?? '';
  const severity = params.get('severity') ?? '';
  const service = params.get('service') ?? '';
  const incidents = useQuery({
    queryKey: ['incidents', range, status, service],
    queryFn: () =>
      api<{ incidents: Incident[] }>(`/api/incidents${qs({ range, status, service, limit: 200 })}`),
    refetchInterval: 10_000,
  });
  const slos = useQuery({
    queryKey: ['slos'],
    queryFn: () => api<SlosResponse>('/api/slos'),
    refetchInterval: 10_000,
  });
  const setFilter = (key: string, value: string) =>
    setParams((p) => {
      if (value) p.set(key, value);
      else p.delete(key);
      return p;
    });

  return (
    <>
      <PageHeader
        title="Incidents"
        description="Incidents opened by the SLO engine's burn-rate rules. Acknowledging stops escalation; an incident still resolves on its own once the burn stops."
        actions={<RangePicker value={range} onChange={setRange} options={['1h', '24h', '7d']} />}
      />
      <div
        className="grid"
        style={{
          gridTemplateColumns: incidentId ? 'minmax(340px, 0.9fr) minmax(0, 1.6fr)' : '1fr',
          alignItems: 'start',
        }}
      >
        <Panel
          title="Incident list"
          actions={
            <>
              <select
                value={status}
                onChange={(e) => setFilter('status', e.target.value)}
                aria-label="Status"
              >
                <option value="">All statuses</option>
                <option value="open">Open</option>
                <option value="resolved">Resolved</option>
              </select>
              <select
                value={severity}
                onChange={(e) => setFilter('severity', e.target.value)}
                aria-label="Severity"
              >
                <option value="">All severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="warning">Warning</option>
              </select>
              <input
                placeholder="service"
                value={service}
                onChange={(e) => setFilter('service', e.target.value)}
                aria-label="Service"
                style={{ width: 120 }}
              />
            </>
          }
          flush
        >
          <Query query={incidents} height={300}>
            {(data) => {
              const list = data.incidents.filter((i) => !severity || i.severity === severity);
              return list.length === 0 ? (
                <Empty>No incidents match.</Empty>
              ) : (
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Severity</th>
                        <th>SLO / alert</th>
                        <th>Service</th>
                        <th>Status</th>
                        <th className="num">Burn now</th>
                        <th>Opened</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((i) => (
                        <tr
                          key={i.incidentId}
                          className={`clickable ${i.incidentId === incidentId ? 'selected' : ''}`}
                          onClick={() =>
                            navigate(
                              `/incidents/${encodeURIComponent(i.incidentId)}?${params.toString()}`,
                            )
                          }
                        >
                          <td>
                            <SeverityBadge severity={i.severity} />
                          </td>
                          <td>{i.slo || i.alertKey}</td>
                          <td>{i.service || 'pipeline'}</td>
                          <td>
                            <StatusBadge status={i.status} />
                          </td>
                          <td className="num">{burn(currentBurn(i, slos.data))}</td>
                          <td title={dateTime(i.createdAt)}>{ago(i.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }}
          </Query>
        </Panel>
        {incidentId && <IncidentView incidentId={incidentId} slos={slos.data} />}
      </div>
    </>
  );
}
