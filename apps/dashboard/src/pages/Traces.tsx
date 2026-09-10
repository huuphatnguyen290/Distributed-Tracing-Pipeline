import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, qs } from '../api';
import type { ServiceSummary, TraceSummary } from '../api';
import { Badge, Empty, PageHeader, Panel, Query, RANGES } from '../components/ui';
import { dateTime, ms, num, shortId } from '../format';

const FILTER_KEYS = [
  'traceId',
  'service',
  'operation',
  'minDurationMs',
  'maxDurationMs',
  'status',
  'httpStatus',
] as const;
const PAGE = 50;

export function TracesPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const range = params.get('range') ?? '1h';
  const sort = params.get('sort') ?? 'start_time';
  const order = params.get('order') ?? 'desc';
  const offset = Number(params.get('offset') ?? 0);
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? '']));
  const [draft, setDraft] = useState(filters);

  const services = useQuery({
    queryKey: ['services', range],
    queryFn: () => api<{ services: ServiceSummary[] }>(`/api/services${qs({ range })}`),
  });
  const traces = useQuery({
    queryKey: ['traces', params.toString()],
    queryFn: () =>
      api<{ traces: TraceSummary[]; total: number }>(
        `/api/traces${qs({ ...filters, range, sort, order, limit: PAGE, offset })}`,
      ),
    placeholderData: keepPreviousData,
  });

  const update = (changes: Record<string, string>) =>
    setParams((p) => {
      for (const [k, v] of Object.entries(changes)) {
        if (v) p.set(k, v);
        else p.delete(k);
      }
      if (!('offset' in changes)) p.delete('offset');
      return p;
    });

  const sortBy = (column: string) =>
    update({ sort: column, order: sort === column && order === 'desc' ? 'asc' : 'desc' });
  const arrow = (column: string) => (sort === column ? (order === 'desc' ? ' ↓' : ' ↑') : '');

  return (
    <>
      <PageHeader
        title="Trace explorer"
        description="Search every stored trace. Span counts are exact unique span IDs, so redelivered spans never inflate them."
      />
      <Panel>
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault();
            const id = draft.traceId?.trim().toLowerCase();
            if (id && /^[0-9a-f]{32}$/.test(id)) {
              navigate(`/traces/${id}`);
              return;
            }
            update(draft as Record<string, string>);
          }}
        >
          <label className="field">
            Trace ID
            <input
              value={draft.traceId}
              placeholder="32 hex characters"
              onChange={(e) => setDraft({ ...draft, traceId: e.target.value })}
            />
          </label>
          <label className="field">
            Service
            <select
              value={draft.service}
              onChange={(e) => setDraft({ ...draft, service: e.target.value })}
            >
              <option value="">Any service</option>
              {services.data?.services.map((s) => (
                <option key={s.service}>{s.service}</option>
              ))}
            </select>
          </label>
          <label className="field">
            Operation / endpoint
            <input
              value={draft.operation}
              placeholder="e.g. POST /api/checkout"
              onChange={(e) => setDraft({ ...draft, operation: e.target.value })}
            />
          </label>
          <label className="field">
            Min duration (ms)
            <input
              type="number"
              min={0}
              value={draft.minDurationMs}
              onChange={(e) => setDraft({ ...draft, minDurationMs: e.target.value })}
            />
          </label>
          <label className="field">
            Max duration (ms)
            <input
              type="number"
              min={0}
              value={draft.maxDurationMs}
              onChange={(e) => setDraft({ ...draft, maxDurationMs: e.target.value })}
            />
          </label>
          <label className="field">
            Status
            <select
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value })}
            >
              <option value="">Any</option>
              <option value="ok">OK</option>
              <option value="error">Error</option>
            </select>
          </label>
          <label className="field">
            HTTP status
            <input
              type="number"
              min={100}
              max={599}
              value={draft.httpStatus}
              placeholder="e.g. 503"
              onChange={(e) => setDraft({ ...draft, httpStatus: e.target.value })}
            />
          </label>
          <label className="field">
            Time range
            <select value={range} onChange={(e) => update({ range: e.target.value })}>
              {RANGES.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          <div className="toolbar">
            <button type="submit" className="primary">
              Search
            </button>
            <button
              type="button"
              onClick={() => {
                const cleared = Object.fromEntries(FILTER_KEYS.map((k) => [k, '']));
                setDraft(cleared);
                update(cleared);
              }}
            >
              Clear
            </button>
          </div>
        </form>
      </Panel>

      <div style={{ marginTop: 14 }}>
        <Panel
          title="Traces"
          sub={
            traces.data
              ? `${num(traces.data.total)} matching · showing ${offset + 1}–${offset + traces.data.traces.length}`
              : undefined
          }
          actions={
            traces.data && (
              <>
                <button
                  type="button"
                  className="small"
                  disabled={offset === 0}
                  onClick={() => update({ offset: String(Math.max(0, offset - PAGE)) })}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="small"
                  disabled={offset + PAGE >= traces.data.total}
                  onClick={() => update({ offset: String(offset + PAGE) })}
                >
                  Next
                </button>
              </>
            )
          }
          flush
        >
          <Query query={traces} height={300}>
            {(data) =>
              data.traces.length === 0 ? (
                <Empty>No traces match these filters in the last {range}.</Empty>
              ) : (
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Trace</th>
                        <th>Root operation</th>
                        <th
                          className="num"
                          style={{ cursor: 'pointer' }}
                          onClick={() => sortBy('duration')}
                        >
                          Duration{arrow('duration')}
                        </th>
                        <th
                          className="num"
                          style={{ cursor: 'pointer' }}
                          onClick={() => sortBy('span_count')}
                        >
                          Spans{arrow('span_count')}
                        </th>
                        <th className="num">Services</th>
                        <th>Status</th>
                        <th className="num">HTTP</th>
                        <th style={{ cursor: 'pointer' }} onClick={() => sortBy('start_time')}>
                          Started{arrow('start_time')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.traces.map((t) => (
                        <tr
                          key={t.traceId}
                          className="clickable"
                          onClick={() => navigate(`/traces/${t.traceId}`)}
                        >
                          <td className="mono">
                            <Link to={`/traces/${t.traceId}`} onClick={(e) => e.stopPropagation()}>
                              {shortId(t.traceId, 12)}
                            </Link>
                          </td>
                          <td className="truncate" title={t.rootOperation ?? ''}>
                            {t.hasRoot ? (
                              <>
                                <span style={{ color: 'var(--text-secondary)' }}>
                                  {t.rootService} ·{' '}
                                </span>
                                {t.rootOperation}
                              </>
                            ) : (
                              <Badge
                                tone="warn"
                                title="The root span has not arrived (lost or still in flight)"
                              >
                                root missing
                              </Badge>
                            )}
                          </td>
                          <td className="num">{ms(t.durationMs)}</td>
                          <td className="num">
                            {num(t.spanCount)}
                            {t.errorSpanCount > 0 && (
                              <span style={{ color: '#f07071' }}> · {t.errorSpanCount} err</span>
                            )}
                          </td>
                          <td className="num" title={t.services.join(', ')}>
                            {t.serviceCount}
                          </td>
                          <td>
                            {t.errorSpanCount > 0 || t.rootStatus === 'ERROR' ? (
                              <Badge tone="bad">error</Badge>
                            ) : (
                              <Badge tone="ok">ok</Badge>
                            )}
                          </td>
                          <td className="num">{t.rootHttpStatus || '—'}</td>
                          <td>{dateTime(t.startTime)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </Query>
        </Panel>
      </div>
    </>
  );
}
