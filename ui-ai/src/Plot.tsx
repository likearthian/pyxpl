import React, { useId, useLayoutEffect, useRef, useState } from "react";

type Props = {
  title?: string;
  data: Record<string, unknown>[];
  xKey: string;
  series: string[];
  bars?: boolean;
  color?: string;
  height?: number;
};

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 4 });
const exact = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 15 });

export function Plot({ title, data, xKey, series, bars, color, height = 230 }: Props) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(500);
  const [active, inspect] = useState<number | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(Math.max(160, Math.floor(entry.contentRect.width))));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);

  const rows = Array.isArray(data) ? data : [];
  const count = rows.length;
  const paint = (i: number) => color || "var(--plot-" + (i % 7) + ")";
  const label = (i: number) => String(rows[i]?.[xKey] ?? "");
  let low = 0, high = 0, valid = false;
  const values = series.map(key => rows.map(row => {
    const raw = row?.[key];
    const v = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
    if (!Number.isFinite(v)) return null;
    valid = true;
    low = Math.min(low, v);
    high = Math.max(high, v);
    return v;
  }));
  const rough = (high - low || 1) / (height < 180 ? 3 : 5);
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 2.5, 5, 10].find(n => n * unit >= rough) || 10) * unit;
  const first = Math.floor(low / step);
  const last = Math.ceil(high / step) || (first ? 0 : 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
  const left = Math.max(36, ...ticks.map(v => compact.format(v).length * 7 + 12));
  const right = width - (bars ? 6 : 24);
  const bottom = height - 29;
  const slot = (right - left) / Math.max(1, bars ? count : count - 1);
  const x = (i: number) => left + (i + (bars || count === 1 ? .5 : 0)) * slot;
  const y = (v: number) => bottom - (v / step - first) / (last - first) * (bottom - 14);
  const stride = Math.max(1, Math.ceil(52 / slot));
  const limit = Math.max(3, Math.floor(Math.min(105, slot * stride - 6) / 7));
  const selected = active !== null && active < count ? active : null;
  const area = !bars && series.length === 1 && count > 1 && values[0].every(v => v !== null);
  return <section className="openui-chart">
    {title && <div className="openui-chart-title">{title}</div>}
    {series.length > 1 && <div className="openui-legend">{series.map((key, i) =>
      <span className="openui-legend-item" key={key}><i style={{ background: paint(i) }}/>{key}</span>
    )}</div>}
    <div ref={ref} className="openui-plot">
      {!valid ? <div className="openui-chart-empty">No numeric data to plot</div> :
        <svg className="openui-svg" viewBox={'0 0 ' + width + ' ' + height} tabIndex={0}
          aria-label={(title || series.join(", ")) + ". Use arrow keys to inspect values."}
          onFocus={() => inspect(0)} onBlur={() => inspect(null)} onPointerLeave={() => inspect(null)}
          onKeyDown={e => {
            if (e.key === "Escape") inspect(null);
            if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
              e.preventDefault();
              inspect(Math.max(0, Math.min(count - 1, (selected ?? 0) + (e.key === "ArrowLeft" ? -1 : 1))));
            }
          }}
          onPointerMove={e => {
            const rect = e.currentTarget.getBoundingClientRect();
            const px = (e.clientX - rect.left) * width / rect.width;
            inspect(Math.max(0, Math.min(count - 1, Math.round((px - x(0)) / slot))));
          }}>
          {ticks.map(v => <g key={v}>
            <line x1={left} x2={right} y1={y(v)} y2={y(v)} className="openui-axis-grid" strokeDasharray={v ? "3 4" : undefined}/>
            <text x={left - 9} y={y(v) + 4} textAnchor="end" className="openui-axis-label">{compact.format(v)}</text>
          </g>)}
          {values.map((points, k) => {
            if (bars) {
              const w = Math.min(54, slot * .62);
              return points.map((v, i) => v === null ? null :
                <rect key={i} x={x(i) - w/2} y={Math.min(y(0), y(v))} width={w} height={Math.abs(y(0) - y(v))}
                  rx={Math.min(4, w/4)} fill={v < 0 ? "var(--plot-4)" : paint(k)} opacity={selected === null || selected === i ? 1 : .5}/>);
            }
            const path = points.map((v,i) => v === null ? "" :
              (points[i-1] == null ? "M" : "L") + x(i) + " " + y(v)).join(" ");
            return <g key={k}>
              {area && <>
                <defs><linearGradient id={id} x2="0" y2="1">
                  <stop stopColor={paint(k)} stopOpacity=".24"/><stop offset="1" stopColor={paint(k)} stopOpacity=".01"/>
                </linearGradient></defs>
                <path d={path + " V " + y(0) + " H " + left + " Z"} fill={"url(#" + id + ")"}/>
              </>}
              <path d={path} fill="none" stroke={paint(k)} strokeWidth="2.5" strokeLinejoin="round"/>
              {points.map((v,i) => v !== null && (selected === i || count < 14 || i === count-1 ||
                (points[i-1] == null && points[i+1] == null)) &&
                <circle key={i} cx={x(i)} cy={y(v)} r={selected === i ? 5 : 3.5} fill={paint(k)} stroke="var(--sheet)" strokeWidth="1.5"/>)}
            </g>;
          })}
          {rows.map((_,i) => {
            if (i % stride) return null;
            const text = label(i);
            const n = Math.min(limit, Math.floor(Math.min(x(i), width-x(i)) * 2 / 7));
            return <text key={i} x={x(i)} y={height-7} textAnchor="middle" className="openui-axis-label">
              {text.length > n ? text.slice(0,n-1) + "…" : text}
            </text>;
          })}
          {selected !== null && <line x1={x(selected)} x2={x(selected)} y1="8" y2={bottom} stroke="var(--muted)" strokeDasharray="3 3"/>}
        </svg>}
      {valid && selected !== null && <div className="openui-tip" role="status"
        style={x(selected) > width / 2 ? {right: width-x(selected)+8} : {left: x(selected)+8}}>
        <strong>{label(selected)}</strong>
        {series.map((key,i) => {
          const val = values[i][selected];
          return <div key={key}>{key} <b>{val === null ? "—" : exact.format(val)}</b></div>;
        })}
      </div>}
    </div>
  </section>;
}
