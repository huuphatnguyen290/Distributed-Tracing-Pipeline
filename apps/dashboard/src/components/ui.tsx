import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { UseQueryResult } from '@tanstack/react-query';
import { ApiError } from '../api';

export function Panel(props: {
  title?: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  flush?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${props.className ?? ''}`}>
      {(props.title || props.actions) && (
        <div className="panel-head">
          <div>
            {props.title && <div className="panel-title">{props.title}</div>}
            {props.sub && <div className="panel-sub">{props.sub}</div>}
          </div>
          {props.actions && <div className="toolbar">{props.actions}</div>}
        </div>
      )}
      <div className={`panel-body ${props.flush ? 'flush' : ''}`}>{props.children}</div>
    </section>
  );
}

export function Stat(props: { label: string; value: ReactNode; note?: ReactNode; title?: string }) {
  return (
    <div className="stat" title={props.title}>
      <div className="stat-label">{props.label}</div>
      <div className="stat-value">{props.value}</div>
      {props.note !== undefined && <div className="stat-note">{props.note}</div>}
    </div>
  );
}

export type Tone = 'ok' | 'warn' | 'serious' | 'bad' | 'info' | 'neutral';

export function Badge(props: {
  tone?: Tone;
  children: ReactNode;
  plain?: boolean;
  title?: string;
}) {
  return (
    <span
      className={`badge ${props.tone ?? 'neutral'} ${props.plain ? 'plain' : ''}`}
      title={props.title}
    >
      {props.children}
    </span>
  );
}

const SEVERITY_TONE: Record<string, Tone> = { critical: 'bad', high: 'serious', warning: 'warn' };
export function SeverityBadge({ severity }: { severity: string | null }) {
  if (!severity) return <Badge>none</Badge>;
  return <Badge tone={SEVERITY_TONE[severity] ?? 'neutral'}>{severity}</Badge>;
}

const STATUS_TONE: Record<string, Tone> = {
  FIRING: 'bad',
  PENDING: 'warn',
  ACKNOWLEDGED: 'serious',
  RESOLVED: 'ok',
  NORMAL: 'ok',
};
export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] ?? 'neutral'}>{status.toLowerCase()}</Badge>;
}

const SLI_TONE: Record<string, Tone> = {
  ok: 'ok',
  stale: 'bad',
  no_data: 'neutral',
  insufficient_traffic: 'warn',
};
export function DataStateBadge({ state }: { state: string }) {
  return <Badge tone={SLI_TONE[state] ?? 'neutral'}>{state.replace('_', ' ')}</Badge>;
}

export function Loading({ height = 120 }: { height?: number }) {
  return <div className="skeleton" style={{ height }} aria-label="Loading" role="status" />;
}

export function ErrorState({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : String(error);
  const hint =
    error instanceof ApiError && error.status === 401
      ? 'Set the API token in the sidebar.'
      : error instanceof ApiError && error.status === 403
        ? 'Demo controls are disabled on this API (DEMO_CONTROLS_ENABLED).'
        : error instanceof ApiError && error.status === 504
          ? 'The query hit its time limit. Try a shorter range.'
          : error instanceof TypeError
            ? 'The observability API is not reachable.'
            : null;
  return (
    <div className="state error" role="alert">
      {message}
      {hint && (
        <div className="panel-sub" style={{ marginTop: 4 }}>
          {hint}
        </div>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="state">{children}</div>;
}

/** Render a query's loading and error states, then its data. */
export function Query<T>(props: {
  query: UseQueryResult<T>;
  height?: number;
  children: (data: T) => ReactNode;
}) {
  const { query } = props;
  if (query.isPending) return <Loading height={props.height} />;
  if (query.isError) return <ErrorState error={query.error} />;
  return <>{props.children(query.data)}</>;
}

export const RANGES = ['5m', '15m', '1h', '6h', '24h', '7d'] as const;

/** Time range kept in the URL so views are shareable. */
export function useRange(fallback: string = '15m'): [string, (range: string) => void] {
  const [params, setParams] = useSearchParams();
  const range = params.get('range') ?? fallback;
  return [
    range,
    (next) =>
      setParams(
        (p) => {
          p.set('range', next);
          return p;
        },
        { replace: true },
      ),
  ];
}

export function RangePicker(props: {
  value: string;
  onChange: (range: string) => void;
  options?: readonly string[];
}) {
  return (
    <div className="segmented" role="group" aria-label="Time range">
      {(props.options ?? RANGES).map((r) => (
        <button
          key={r}
          type="button"
          className={r === props.value ? 'active' : ''}
          aria-pressed={r === props.value}
          onClick={() => props.onChange(r)}
        >
          {r}
        </button>
      ))}
    </div>
  );
}

export function PageHeader(props: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1>{props.title}</h1>
        {props.description && <p>{props.description}</p>}
      </div>
      {props.actions && <div className="toolbar">{props.actions}</div>}
    </header>
  );
}

/** Budget meter: remaining fraction, coloured by how much is left. */
export function BudgetMeter({ remaining }: { remaining: number | null }) {
  if (remaining === null) return <div className="meter" title="No data" />;
  const clamped = Math.max(0, Math.min(1, remaining));
  const color =
    remaining <= 0
      ? 'var(--critical)'
      : remaining < 0.25
        ? 'var(--serious)'
        : remaining < 0.5
          ? 'var(--warning)'
          : 'var(--good)';
  return (
    <div
      className="meter"
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
    >
      <div style={{ width: `${clamped * 100}%`, background: color }} />
    </div>
  );
}
