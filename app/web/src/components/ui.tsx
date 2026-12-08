import { useEffect, useRef, useState, type ReactNode } from "react";
import { LAYERS, toneOf } from "../lib/domain";
import { download, type ExportFormat } from "../lib/exporter";
import type { Load } from "../lib/load";
import { Link } from "../lib/router";
import type { SpanLayer } from "../api/types";

export function Status({ value, label }: { value: string; label?: string }) {
  return (
    <span className="status" data-tone={toneOf(value)}>
      {label ?? value.replace(/_/g, " ")}
    </span>
  );
}

export function Tag({ children, tone, mono }: { children: ReactNode; tone?: string; mono?: boolean }) {
  return (
    <span className={mono ? "tag mono" : "tag"} data-tone={tone}>
      {children}
    </span>
  );
}

export function LayerTag({ layer }: { layer: SpanLayer }) {
  const m = LAYERS[layer];
  return (
    <span className="layer-tag">
      <i style={{ background: m.color }} />
      {m.label}
    </span>
  );
}

export function PageHead({ title, sub, crumb, actions }: { title: ReactNode; sub?: ReactNode; crumb?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        {crumb}
        <h1>{title}</h1>
        {sub ? <p>{sub}</p> : null}
      </div>
      {actions ? <div className="actions">{actions}</div> : null}
    </div>
  );
}

export function Sheet({ title, aside, children, flush, className, id }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; flush?: boolean; className?: string; id?: string }) {
  return (
    <section className={`sheet ${className ?? ""}`} id={id} aria-label={typeof title === "string" ? title : undefined}>
      {title ? (
        <div className="sheet-head">
          <h2>{title}</h2>
          {aside ? <div className="aside">{aside}</div> : null}
        </div>
      ) : null}
      <div className={flush ? "sheet-body flush" : "sheet-body"}>{children}</div>
    </section>
  );
}

export interface MetricProps {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  to?: string;
  title?: string;
}

export function Metrics({ items }: { items: MetricProps[] }) {
  return (
    <div className="metrics">
      {items.map((m) =>
        m.to ? (
          <Link key={m.label} className="metric" to={m.to} title={m.title ?? `Open the traces behind ${m.label.toLowerCase()}`}>
            <div className="label">{m.label}</div>
            <div className="value">{m.value}</div>
            {m.sub ? <div className="sub">{m.sub}</div> : null}
          </Link>
        ) : (
          <div key={m.label} className="metric" title={m.title}>
            <div className="label">{m.label}</div>
            <div className="value">{m.value}</div>
            {m.sub ? <div className="sub">{m.sub}</div> : null}
          </div>
        ),
      )}
    </div>
  );
}

export function Loading({ rows = 6 }: { rows?: number }) {
  return (
    <div style={{ padding: "16px 14px", display: "grid", gap: 12 }} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="skeleton" style={{ width: `${92 - ((i * 17) % 40)}%` }} />
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state" role="status">
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

export function ErrorState({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="state error" role="alert">
      <h3>This view could not load</h3>
      <p>{message}</p>
      {retry ? (
        <button className="btn" onClick={retry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** Renders a load: skeleton first, the error with a retry, then the children with the data. */
export function Loaded<T>({ load, rows, children }: { load: Load<T>; rows?: number; children: (data: T) => ReactNode }) {
  if (load.error && !load.data) return <ErrorState message={load.error} retry={load.reload} />;
  if (!load.data) return <Loading rows={rows} />;
  return (
    <>
      {load.loading ? <div className="progress-line" aria-hidden="true" /> : null}
      {load.error ? <div className="notice" data-tone="failed" style={{ marginBottom: 10 }}>Showing the last answer: {load.error}</div> : null}
      {children(load.data)}
    </>
  );
}

export function ExportMenu({ name, rows }: { name: string; rows: () => ReadonlyArray<Record<string, unknown>> }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const go = (f: ExportFormat) => {
    download(name, f, rows());
    setOpen(false);
  };
  return (
    <div className="menu" ref={ref}>
      <button className="btn small" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Export
      </button>
      {open ? (
        <div className="menu-list" role="menu">
          <button role="menuitem" onClick={() => go("csv")}>
            CSV
          </button>
          <button role="menuitem" onClick={() => go("ndjson")}>
            NDJSON
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, tabs, onChange }: { value: T; tabs: Array<{ id: T; label: string; disabled?: boolean }>; onChange: (v: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={t.id === value} disabled={t.disabled} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Chip({ label, value, onClear }: { label: string; value: string; onClear: () => void }) {
  return (
    <span className="chip">
      {label} <b>{value}</b>
      <button aria-label={`Clear ${label}`} onClick={onClear}>
        ×
      </button>
    </span>
  );
}

/** A small inline bar for a number inside a table cell. */
export function CellBar({ value, max, children }: { value: number; max: number; children: ReactNode }) {
  return (
    <span className="cell-bar">
      {children}
      <span className="track">
        <span className="fill" style={{ display: "block", width: `${max > 0 ? Math.min(100, (value / max) * 100) : 0}%` }} />
      </span>
    </span>
  );
}
