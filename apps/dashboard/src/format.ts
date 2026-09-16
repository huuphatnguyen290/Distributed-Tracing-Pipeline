/**
 * Formatting for measured values. Missing data renders as an em dash, never
 * as zero: "no traffic" and "0% errors" are different facts.
 */
export const NO_DATA = '—';

const isNum = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v);

export function ms(value: number | null | undefined): string {
  if (!isNum(value)) return NO_DATA;
  if (value >= 60_000) return `${(value / 60_000).toFixed(1)} min`;
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
  if (value >= 100) return `${value.toFixed(0)} ms`;
  if (value >= 1) return `${value.toFixed(1)} ms`;
  return `${(value * 1000).toFixed(0)} µs`;
}

export function seconds(value: number | null | undefined): string {
  return isNum(value) ? ms(value * 1000) : NO_DATA;
}

/** A ratio (0..1) as a percentage. Availability needs more digits near 100%. */
export function pct(value: number | null | undefined, digits?: number): string {
  if (!isNum(value)) return NO_DATA;
  const p = value * 100;
  const d = digits ?? (p > 99 && p < 100 ? 3 : p < 1 && p > 0 ? 2 : 1);
  return `${p.toFixed(d)}%`;
}

export function num(value: number | null | undefined, digits = 0): string {
  if (!isNum(value)) return NO_DATA;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

/** Compact counts: 1.2k, 3.4M. */
export function compact(value: number | null | undefined): string {
  if (!isNum(value)) return NO_DATA;
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1)}k`;
  return num(value, abs < 10 ? 2 : abs < 100 ? 1 : 0);
}

export function rate(value: number | null | undefined, unit = '/s'): string {
  return isNum(value) ? `${compact(value)}${unit}` : NO_DATA;
}

export function burn(value: number | null | undefined): string {
  if (!isNum(value)) return NO_DATA;
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)}×`;
}

export function duration(msValue: number | null | undefined): string {
  if (!isNum(msValue)) return NO_DATA;
  const s = Math.round(msValue / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function ago(iso: string | number | null | undefined, now = Date.now()): string {
  if (iso === null || iso === undefined) return NO_DATA;
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return NO_DATA;
  const diff = now - t;
  if (diff < 0) return `in ${duration(-diff)}`;
  if (diff < 5000) return 'just now';
  return `${duration(diff)} ago`;
}

export function clock(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined) return NO_DATA;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return NO_DATA;
  return d.toLocaleTimeString('en-GB', { hour12: false });
}

export function dateTime(iso: string | number | null | undefined): string {
  if (iso === null || iso === undefined) return NO_DATA;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return NO_DATA;
  return d.toLocaleString('en-GB', {
    hour12: false,
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function shortId(id: string, length = 8): string {
  return id.length > length ? id.slice(0, length) : id;
}

/** Health from an error rate and freshness, for status dots. */
export type Health = 'ok' | 'warn' | 'bad' | 'unknown';

export function healthOf(
  errorRate: number | null | undefined,
  stalenessSeconds?: number | null,
): Health {
  if (isNum(stalenessSeconds) && stalenessSeconds > 120) return 'unknown';
  if (!isNum(errorRate)) return 'unknown';
  if (errorRate >= 0.05) return 'bad';
  if (errorRate >= 0.01) return 'warn';
  return 'ok';
}
