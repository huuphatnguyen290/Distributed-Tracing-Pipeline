import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { clock, NO_DATA } from '../format';
import { Empty } from './ui';

/**
 * One time-series chart for the whole dashboard: 2px lines, one y-axis,
 * recessive grid, crosshair tooltip, legend whenever there is more than one
 * series. Gaps (null) stay gaps: no traffic is not drawn as zero.
 */
export interface Series {
  key: string;
  label: string;
  /** A categorical slot, e.g. 'var(--series-1)'. Fixed per entity, never by rank. */
  color: string;
  dashed?: boolean;
}

export const SERIES = {
  1: 'var(--series-1)',
  2: 'var(--series-2)',
  3: 'var(--series-3)',
  4: 'var(--series-4)',
  5: 'var(--series-5)',
  6: 'var(--series-6)',
  7: 'var(--series-7)',
} as const;

interface TooltipEntry {
  dataKey?: string | number;
  value?: number | string | null;
}

function ChartTooltip(props: {
  active?: boolean;
  label?: string | number;
  payload?: TooltipEntry[];
  series: Series[];
  format: (v: number) => string;
}) {
  if (!props.active || !props.payload?.length) return null;
  return (
    <div className="chart-tooltip">
      <div className="tt-time">{clock(props.label ?? null)}</div>
      {props.series.map((s) => {
        const entry = props.payload?.find((p) => p.dataKey === s.key);
        const value = entry?.value;
        return (
          <div className="tt-row" key={s.key}>
            <span className="tt-key">
              <span className="swatch" style={{ background: s.color }} />
              {s.label}
            </span>
            <b>{typeof value === 'number' ? props.format(value) : NO_DATA}</b>
          </div>
        );
      })}
    </div>
  );
}

export function TimeSeriesChart(props: {
  data: ReadonlyArray<object>;
  series: Series[];
  format: (v: number) => string;
  height?: number;
  /** Horizontal reference, e.g. an objective or alert threshold. */
  reference?: { value: number; label: string };
  yDomain?: [number | 'auto' | 'dataMin', number | 'auto' | 'dataMax'];
  empty?: string;
}) {
  const height = props.height ?? 200;
  const rows = props.data as ReadonlyArray<Record<string, unknown>>;
  const hasData = rows.some((d) => props.series.some((s) => typeof d[s.key] === 'number'));
  if (!hasData) return <Empty>{props.empty ?? 'No data in this range.'}</Empty>;
  return (
    <div>
      {props.series.length > 1 && (
        <div className="legend" aria-label="Legend">
          {props.series.map((s) => (
            <span key={s.key}>
              <span className="swatch" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <ResponsiveContainer width="100%" height={height}>
        <LineChart
          data={rows as Array<Record<string, unknown>>}
          margin={{ top: 10, right: 16, bottom: 0, left: 0 }}
        >
          <CartesianGrid stroke="var(--grid)" vertical={false} />
          <XAxis
            dataKey="time"
            tickFormatter={(t: string) => clock(t).slice(0, 5)}
            stroke="var(--axis)"
            tick={{ fill: 'var(--text-secondary)', fontSize: 11 }}
            minTickGap={40}
            tickLine={false}
          />
          <YAxis
            stroke="var(--axis)"
            tick={{ fill: 'var(--text-secondary)', fontSize: 11 }}
            tickFormatter={(v: number) => props.format(v)}
            width={64}
            tickLine={false}
            axisLine={false}
            domain={props.yDomain ?? [0, 'auto']}
          />
          <Tooltip
            cursor={{ stroke: 'var(--border-strong)', strokeWidth: 1 }}
            content={(p) => (
              <ChartTooltip
                active={p.active}
                label={p.label as string | number | undefined}
                payload={p.payload as unknown as TooltipEntry[] | undefined}
                series={props.series}
                format={props.format}
              />
            )}
          />
          {props.reference && (
            <ReferenceLine
              y={props.reference.value}
              stroke="var(--text-muted)"
              strokeDasharray="4 4"
              label={{
                value: props.reference.label,
                position: 'insideTopRight',
                fill: 'var(--text-secondary)',
                fontSize: 11,
              }}
            />
          )}
          {props.series.map((s) => (
            <Line
              key={s.key}
              type="monotone"
              dataKey={s.key}
              name={s.label}
              stroke={s.color}
              strokeWidth={2}
              strokeDasharray={s.dashed ? '5 4' : undefined}
              dot={false}
              activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface-1)' }}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
