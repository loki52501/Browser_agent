/**
 * Hand-drawn SVG charts: thin marks, a recessive grid, one y axis, a hover layer on every chart.
 * Clicking a time bucket opens the traces of that bucket.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Bucket } from "../api/types";
import { Link } from "../lib/router";

export interface Series {
  name: string;
  color: string;
  dashed?: boolean;
  points: Bucket[];
}

const PAD = { l: 58, r: 10, t: 8, b: 22 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function timeLabel(t: number, step: number): string {
  const d = new Date(t);
  if (step >= 86_400_000) return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: step < 3_600_000 ? "2-digit" : undefined });
}

/** The chart's drawn width in CSS pixels, so text and marks keep their size at any width. */
function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(240, Math.round(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Hover index from the pointer: `toIndex` maps an x in chart units to an item, or null. */
function useHover(W: number, toIndex: (x: number) => number | null) {
  const ref = useRef<SVGSVGElement>(null);
  const [i, setI] = useState<number | null>(null);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const box = ref.current!.getBoundingClientRect();
    setI(toIndex(((e.clientX - box.left) / box.width) * W));
  };
  return { ref, i, onMove, clear: () => setI(null) };
}

const clampIndex = (k: number, n: number) => (n === 0 ? null : Math.max(0, Math.min(n - 1, k)));

function Axes({ W, ymax, h, fmt, xs, step }: { W: number; ymax: number; h: number; fmt: (v: number) => string; xs: number[]; step: number }) {
  const ih = h - PAD.t - PAD.b;
  const ticks = [0, 0.5, 1];
  const every = Math.max(1, Math.ceil(xs.length / Math.max(2, Math.floor(W / 90))));
  const x = (k: number) => PAD.l + (xs.length > 1 ? (k / (xs.length - 1)) * (W - PAD.l - PAD.r) : 0);
  return (
    <g className="axis">
      {ticks.map((f) => (
        <g key={f}>
          <line className={f === 0 ? "baseline" : "grid-line"} x1={PAD.l} x2={W - PAD.r} y1={PAD.t + ih * (1 - f)} y2={PAD.t + ih * (1 - f)} />
          <text x={PAD.l - 6} y={PAD.t + ih * (1 - f) + 3} textAnchor="end">
            {fmt(ymax * f)}
          </text>
        </g>
      ))}
      {xs.map((t, k) =>
        k % every === 0 ? (
          <text key={t} x={x(k)} y={h - 6} textAnchor="middle">
            {timeLabel(t, step)}
          </text>
        ) : null,
      )}
    </g>
  );
}

/** `zeroIsGap`: a bucket of 0 had no data (a latency), so the line breaks there instead of dropping to 0. */
export function LineChart({ series, fmt, height = 170, onPick, zeroIsGap = false }: { series: Series[]; fmt: (v: number) => string; height?: number; onPick?: (from: number, to: number) => void; zeroIsGap?: boolean }) {
  const [wrap, W] = useWidth();
  const xs = series[0]?.points.map((p) => p.t) ?? [];
  const step = xs.length > 1 ? xs[1]! - xs[0]! : 3_600_000;
  const ymax = niceMax(Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.value))));
  const ih = height - PAD.t - PAD.b;
  const x = (k: number) => PAD.l + (xs.length > 1 ? (k / (xs.length - 1)) * (W - PAD.l - PAD.r) : 0);
  const y = (v: number) => PAD.t + ih * (1 - v / ymax);
  const hv = useHover(W, (px) => clampIndex(Math.round(((px - PAD.l) / (W - PAD.l - PAD.r)) * (xs.length - 1)), xs.length));
  return (
    <div className="chart" ref={wrap}>
      <div className="chart-legend">
        {series.map((s) => (
          <span key={s.name} style={{ color: s.color }}>
            <i className={s.dashed ? "dash" : undefined} style={{ background: s.color }} />
            <span style={{ color: "var(--graphite)" }}>{s.name}</span>
          </span>
        ))}
      </div>
      <svg ref={hv.ref} viewBox={`0 0 ${W} ${height}`} onMouseMove={hv.onMove} onMouseLeave={hv.clear} onClick={() => hv.i !== null && onPick?.(xs[hv.i]!, xs[hv.i]! + step)} style={{ cursor: onPick ? "pointer" : undefined }} role="img" aria-label={series.map((s) => s.name).join(", ")}>
        <Axes W={W} ymax={ymax} h={height} fmt={fmt} xs={xs} step={step} />
        {series.map((s) => (
          <path key={s.name} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray={s.dashed ? "5 4" : undefined} strokeLinejoin="round" strokeLinecap="round" d={s.points.map((p, k) => (zeroIsGap && p.value === 0 ? "" : `${k === 0 || (zeroIsGap && s.points[k - 1]!.value === 0) ? "M" : "L"}${x(k)},${y(p.value)}`)).join(" ")} />
        ))}
        {hv.i !== null ? (
          <g>
            <line x1={x(hv.i)} x2={x(hv.i)} y1={PAD.t} y2={PAD.t + ih} stroke="var(--graphite)" strokeWidth={1} />
            {series.map((s) => (
              <circle key={s.name} cx={x(hv.i!)} cy={y(s.points[hv.i!]?.value ?? 0)} r={4} fill={s.color} stroke="var(--sheet)" strokeWidth={2} />
            ))}
          </g>
        ) : null}
      </svg>
      {hv.i !== null ? (
        <Tip left={`${(x(hv.i) / W) * 100}%`} top={0}>
          <div className="muted" style={{ color: "inherit", opacity: 0.75 }}>{timeLabel(xs[hv.i]!, Math.min(step, 3_600_000))}</div>
          {series.map((s) => (
            <div key={s.name}>
              {s.name} <span className="mono">{fmt(s.points[hv.i!]?.value ?? 0)}</span>
            </div>
          ))}
          {onPick ? <div style={{ opacity: 0.7 }}>click for these traces</div> : null}
        </Tip>
      ) : null}
    </div>
  );
}

function Tip({ left, top, children }: { left: string; top: number; children: ReactNode }) {
  return (
    <div className="chart-tip" style={{ left, top: top + 40 }}>
      {children}
    </div>
  );
}

export function StackedBars({ stacks, fmt, height = 170, onPick }: { stacks: Series[]; fmt: (v: number) => string; height?: number; onPick?: (from: number, to: number) => void }) {
  const [wrap, W] = useWidth();
  const xs = stacks[0]?.points.map((p) => p.t) ?? [];
  const step = xs.length > 1 ? xs[1]! - xs[0]! : 86_400_000;
  const totals = xs.map((_, k) => stacks.reduce((a, s) => a + (s.points[k]?.value ?? 0), 0));
  const ymax = niceMax(Math.max(0, ...totals));
  const ih = height - PAD.t - PAD.b;
  const slot = (W - PAD.l - PAD.r) / Math.max(1, xs.length);
  const bw = Math.max(2, slot - 4);
  const hv = useHover(W, (px) => clampIndex(Math.floor((px - PAD.l) / slot), xs.length));
  const xc = (k: number) => PAD.l + slot * k + slot / 2;
  // Labels a day or more apart name the day, even when each bar is an hour.
  const labelEvery = Math.max(1, Math.ceil(xs.length / 7));
  return (
    <div className="chart" ref={wrap}>
      <div className="chart-legend">
        {stacks.map((s) => (
          <span key={s.name}>
            <i style={{ background: s.color, height: 8, width: 8 }} />
            {s.name}
          </span>
        ))}
      </div>
      <svg
        ref={hv.ref}
        viewBox={`0 0 ${W} ${height}`}
        onMouseMove={hv.onMove}
        onMouseLeave={hv.clear}
        onClick={() => hv.i !== null && onPick?.(xs[hv.i]!, xs[hv.i]! + step)}
        style={{ cursor: onPick ? "pointer" : undefined }}
        role="img"
        aria-label="stacked bars"
      >
        <g className="axis">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className={f === 0 ? "baseline" : "grid-line"} x1={PAD.l} x2={W - PAD.r} y1={PAD.t + ih * (1 - f)} y2={PAD.t + ih * (1 - f)} />
              <text x={PAD.l - 6} y={PAD.t + ih * (1 - f) + 3} textAnchor="end">
                {fmt(ymax * f)}
              </text>
            </g>
          ))}
          {xs.map((t, k) =>
            k % labelEvery === 0 ? (
              <text key={t} x={xc(k)} y={height - 6} textAnchor="middle">
                {timeLabel(t, step * labelEvery)}
              </text>
            ) : null,
          )}
        </g>
        {xs.map((t, k) => {
          let acc = 0;
          return (
            <g key={t} opacity={hv.i === null || hv.i === k ? 1 : 0.55}>
              {stacks.map((s) => {
                const v = s.points[k]?.value ?? 0;
                if (v <= 0) return null;
                const h = (v / ymax) * ih;
                const yTop = PAD.t + ih - ((acc + v) / ymax) * ih;
                acc += v;
                return <rect key={s.name} x={xc(k) - bw / 2} y={yTop + 1} width={bw} height={Math.max(0, h - 2)} rx={1.5} fill={s.color} />;
              })}
            </g>
          );
        })}
      </svg>
      {hv.i !== null && totals[hv.i]! > 0 ? (
        <Tip left={`${(xc(hv.i) / W) * 100}%`} top={0}>
          <div style={{ opacity: 0.75 }}>{labelEvery * step >= 86_400_000 && step < 86_400_000 ? `${timeLabel(xs[hv.i]!, 86_400_000)}, ${timeLabel(xs[hv.i]!, step)}` : timeLabel(xs[hv.i]!, step)}</div>
          {stacks
            .filter((s) => (s.points[hv.i!]?.value ?? 0) > 0)
            .map((s) => (
              <div key={s.name}>
                {s.name} <span className="mono">{fmt(s.points[hv.i!]!.value)}</span>
              </div>
            ))}
          <div>
            total <span className="mono">{fmt(totals[hv.i]!)}</span>
          </div>
        </Tip>
      ) : null}
    </div>
  );
}

/** A row of thin bars, one per item, for small distributions (input size by turn). */
export function Columns({ items, fmt, height = 150 }: { items: Array<{ label: string; value: number; high?: number }>; fmt: (v: number) => string; height?: number }) {
  const [wrap, W] = useWidth();
  const ymax = niceMax(Math.max(0, ...items.map((i) => i.high ?? i.value)));
  const ih = height - PAD.t - PAD.b;
  const slot = (W - PAD.l - PAD.r) / Math.max(1, items.length);
  const bw = Math.min(28, slot - 6);
  const [hover, setHover] = useState<number | null>(null);
  return (
    <div className="chart" ref={wrap}>
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-label="columns" onMouseLeave={() => setHover(null)}>
        <g className="axis">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className={f === 0 ? "baseline" : "grid-line"} x1={PAD.l} x2={W - PAD.r} y1={PAD.t + ih * (1 - f)} y2={PAD.t + ih * (1 - f)} />
              <text x={PAD.l - 6} y={PAD.t + ih * (1 - f) + 3} textAnchor="end">
                {fmt(ymax * f)}
              </text>
            </g>
          ))}
          {items.map((it, k) => (
            <text key={it.label} x={PAD.l + slot * k + slot / 2} y={height - 6} textAnchor="middle">
              {it.label}
            </text>
          ))}
        </g>
        {items.map((it, k) => {
          const cx = PAD.l + slot * k + slot / 2;
          return (
            <g key={it.label} onMouseEnter={() => setHover(k)}>
              <rect x={cx - slot / 2} y={PAD.t} width={slot} height={ih} fill="transparent" />
              {it.high !== undefined ? <rect x={cx - bw / 2} y={PAD.t + ih * (1 - it.high / ymax)} width={bw} height={(ih * it.high) / ymax} rx={2} fill="var(--l-ai-wash)" /> : null}
              <rect x={cx - bw / 2} y={PAD.t + ih * (1 - it.value / ymax)} width={bw} height={(ih * it.value) / ymax} rx={2} fill="var(--l-ai)" opacity={hover === null || hover === k ? 1 : 0.6} />
            </g>
          );
        })}
      </svg>
      {hover !== null ? (
        <Tip left={`${((PAD.l + slot * hover + slot / 2) / W) * 100}%`} top={-30}>
          <div>turn {items[hover]!.label}</div>
          <div>
            p50 <span className="mono">{fmt(items[hover]!.value)}</span>
          </div>
          {items[hover]!.high !== undefined ? (
            <div>
              p95 <span className="mono">{fmt(items[hover]!.high!)}</span>
            </div>
          ) : null}
        </Tip>
      ) : null}
    </div>
  );
}

/** A proportion bar of named parts, each with its own colour and a label in the legend. */
export function Distribution({ parts, fmt }: { parts: Array<{ name: string; value: number; color: string; to?: string }>; fmt?: (v: number) => string }) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  return (
    <div>
      <div className="dist" role="img" aria-label={parts.map((p) => `${p.name} ${p.value}`).join(", ")}>
        {parts.filter((p) => p.value > 0).map((p) => (
          <i key={p.name} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} title={`${p.name}: ${p.value}`} />
        ))}
      </div>
      <div className="cats-legend">
        {parts.map((p) => (
          <span key={p.name}>
            <i style={{ background: p.color }} />
            {p.to ? <Link to={p.to}>{p.name}</Link> : p.name} <b>{fmt ? fmt(p.value) : p.value}</b>
          </span>
        ))}
      </div>
    </div>
  );
}
