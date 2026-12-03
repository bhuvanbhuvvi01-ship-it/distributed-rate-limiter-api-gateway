import { useState } from 'react';
import type { SeriesPoint } from '../lib/api';

const LAYERS = [
  { key: 'allowed', label: 'Allowed', color: 'var(--ok)' },
  { key: 'throttled', label: 'Throttled (429)', color: 'var(--warn)' },
  { key: 'rejected', label: 'Rejected (auth)', color: 'var(--muted)' },
  { key: 'error', label: 'Upstream errors', color: 'var(--err)' },
] as const;

type LayerKey = (typeof LAYERS)[number]['key'];

/** Stacked per-second request chart, drawn as SVG bars (no chart library). */
export function TrafficChart({
  series,
  height = 220,
  width = 1000,
}: {
  series: SeriesPoint[];
  height?: number;
  /** viewBox width: use a smaller value in narrow cards so axis labels stay legible. */
  width?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const pad = { top: 10, right: 6, bottom: 22, left: 34 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const total = (p: SeriesPoint) => LAYERS.reduce((a, l) => a + p[l.key as LayerKey], 0);
  const max = Math.max(4, ...series.map(total));
  const niceMax = max <= 10 ? Math.ceil(max / 2) * 2 : Math.ceil(max / 10) * 10;
  const slot = innerW / Math.max(1, series.length);
  const barW = Math.max(1, slot - (series.length > 150 ? 0.5 : 1.5));
  const y = (v: number) => pad.top + innerH - (v / niceMax) * innerH;
  const fmt = (t: number) => new Date(t).toLocaleTimeString([], { minute: '2-digit', second: '2-digit' });
  const h = hover !== null ? series[hover] : series.at(-1);
  const labelEvery = Math.ceil(series.length / 6);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        {LAYERS.map((l) => (
          <span key={l.key} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: l.color }} />
            {l.label}
            {h && <span className="font-medium tabular-nums text-fg">{h[l.key as LayerKey]}</span>}
          </span>
        ))}
        {h && <span className="ml-auto tabular-nums">{hover !== null ? fmt(h.t) : 'now'} · req/s</span>}
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label="Requests per second by outcome">
        {[0, niceMax / 2, niceMax].map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeDasharray="3 3" />
            <text x={pad.left - 6} y={y(t) + 3} textAnchor="end" fontSize="10" fill="var(--muted)">
              {t}
            </text>
          </g>
        ))}
        {series.map((p, i) => {
          let acc = 0;
          const x = pad.left + i * slot;
          return (
            <g key={p.t} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={x} y={pad.top} width={slot} height={innerH} fill={hover === i ? 'var(--surface-2)' : 'transparent'} />
              {LAYERS.map((l) => {
                const v = p[l.key as LayerKey];
                if (!v) return null;
                const y0 = y(acc + v);
                const hgt = y(acc) - y0;
                acc += v;
                return <rect key={l.key} x={x} y={y0} width={barW} height={hgt} fill={l.color} />;
              })}
              {i % labelEvery === 0 && (
                <text x={x + slot / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--muted)">
                  {fmt(p.t)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
