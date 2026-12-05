import { useState } from 'react';
import { NavLink, Outlet } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, apiToken, setApiToken } from '../api';
import type { PipelineStatus } from '../api';

const NAV = [
  { to: '/', label: 'Overview', end: true },
  { to: '/traces', label: 'Trace Explorer' },
  { to: '/service-map', label: 'Service Map' },
  { to: '/slos', label: 'SLOs & Budgets' },
  { to: '/incidents', label: 'Incidents' },
  { to: '/pipeline', label: 'Telemetry Pipeline' },
  { to: '/chaos', label: 'Chaos Lab' },
  { to: '/benchmarks', label: 'Benchmarks' },
];

function Logo() {
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#252c37" />
      <path
        d="M4 17h6l3-8 5 15 3-9 2 2h5"
        fill="none"
        stroke="#7c8cff"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PipelineHeartbeat() {
  const status = useQuery({
    queryKey: ['pipeline-status-mini'],
    queryFn: () => api<PipelineStatus>('/api/pipeline/status'),
    refetchInterval: 10_000,
  });
  const components = status.data?.components ?? {};
  const names = ['collector', 'consumer', 'slo-engine', 'alert-service'];
  return (
    <div style={{ display: 'grid', gap: 4 }} aria-label="Pipeline components">
      {names.map((n) => {
        const up = components[n];
        return (
          <span key={n} style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span className={`dot ${up === undefined ? '' : up ? 'ok' : 'bad'}`} />
            {n} {up === false && <b style={{ color: '#f07071' }}>down</b>}
          </span>
        );
      })}
    </div>
  );
}

function TokenSetting() {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const hasToken = Boolean(apiToken());
  if (!editing)
    return (
      <button type="button" className="ghost small" onClick={() => setEditing(true)}>
        {hasToken ? 'API token set · change' : 'Set API token'}
      </button>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setApiToken(value.trim() || null);
        setEditing(false);
        window.location.reload();
      }}
      style={{ display: 'grid', gap: 6 }}
    >
      <input
        type="password"
        placeholder="Bearer token (empty clears)"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label="API token"
        autoFocus
      />
      <button type="submit" className="small">
        Save
      </button>
    </form>
  );
}

export function Layout() {
  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand">
          <Logo />
          TracePulse
        </div>
        {NAV.map((item, i) => (
          <NavLink key={item.to} to={item.to} end={item.end} className="nav-link">
            <span className="nav-index">{i + 1}</span>
            {item.label}
          </NavLink>
        ))}
        <div className="sidebar-footer">
          <PipelineHeartbeat />
          <TokenSetting />
          <a href="/docs" target="_blank" rel="noreferrer">
            API reference
          </a>
        </div>
      </nav>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
