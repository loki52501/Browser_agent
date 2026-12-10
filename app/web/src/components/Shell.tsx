import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, DATA_SOURCE } from "../api";
import type { TraceSummary } from "../api/types";
import { LAYERS, PRODUCT } from "../lib/domain";
import { defaultRangeFor, RANGES, rangeKey, type RangeKey } from "../lib/range";
import { href, Link, navigate, setParams, useLocation } from "../lib/router";

export const NAV = [
  { path: "/", label: "Console" },
  { path: "/monitor", label: "Overview" },
  { path: "/monitor/traces", label: "Traces" },
  { path: "/monitor/models", label: "Models" },
  { path: "/monitor/tools", label: "Tools" },
  { path: "/monitor/scripts", label: "Scripts" },
  { path: "/monitor/channels", label: "Channels" },
  { path: "/monitor/store", label: "Store" },
  { path: "/monitor/system", label: "System" },
  { path: "/monitor/security", label: "Security" },
] as const;

type Theme = "light" | "dark";

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
  const toggle = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    if (next === "dark") document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
    localStorage.setItem("catscan.theme", next);
    setTheme(next);
  };
  return [theme, toggle];
}

function useRunning(): TraceSummary | null {
  const [t, setT] = useState<TraceSummary | null>(null);
  useEffect(() => {
    let stop = false;
    const look = () =>
      api
        .traces({ from: Date.now() - 86_400_000, to: Date.now() + 60_000, status: "running", limit: 1 })
        .then((r) => !stop && setT(r.items[0] ?? null))
        .catch(() => !stop && setT(null));
    look();
    const id = setInterval(look, 15_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);
  return t;
}

export function Shell({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const [theme, toggleTheme] = useTheme();
  const [palette, setPalette] = useState(false);
  const running = useRunning();
  const pageDefault = defaultRangeFor(loc.path);
  const range = rangeKey(loc.params, pageDefault);
  const inSettings = loc.path.startsWith("/settings");
  const inConsole = loc.path === "/";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const active = (p: string) => (p === "/" || p === "/monitor" ? loc.path === p : loc.path === p || loc.path.startsWith(`${p}/`));

  return (
    <>
      <a className="sr-only" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Link to={href(inConsole ? "/" : "/monitor")} className="brand" aria-label={inConsole ? PRODUCT.console : `${PRODUCT.monitor} overview`}>
          <span className="brand-mark" aria-hidden="true">
            {(["channel", "ai", "tools", "store"] as const).map((l, i) => (
              <span key={l} style={{ background: LAYERS[l].color, flex: [2, 5, 3, 1][i] }} />
            ))}
          </span>
          {inConsole ? PRODUCT.console : PRODUCT.monitor}
        </Link>
        <nav className="nav" aria-label="Screens">
          {NAV.map((n) => (
            <Link key={n.path} to={href(n.path)} aria-current={active(n.path) ? "page" : undefined}>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="topbar-right">
          {DATA_SOURCE === "mock" ? <span className="mock-flag" title="Seeded sample data in the browser (a VITE_DATA=mock build), not the app's own data.">sample data</span> : null}
          {!inSettings && !inConsole ? (
            <select className="select" aria-label="Time range" value={range} onChange={(e) => setParams({ range: e.target.value === pageDefault ? null : e.target.value })}>
              {(Object.keys(RANGES) as RangeKey[]).map((k) => (
                <option key={k} value={k}>
                  {RANGES[k].label}
                </option>
              ))}
            </select>
          ) : null}
          {running ? (
            <Link className="live-dot" data-on="true" to={href(`/monitor/traces/${running.traceId}`)} title={`Running now: ${running.goal}`}>
              1 running
            </Link>
          ) : (
            <span className="live-dot" title="Nothing running right now">
              idle
            </span>
          )}
          <button className="btn small ghost" onClick={() => setPalette(true)} aria-label="Open the command palette">
            Search <span className="kbd">Ctrl K</span>
          </button>
          <button className="btn small ghost" onClick={toggleTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
            {theme === "dark" ? "Light" : "Dark"}
          </button>
          <Link className="btn small" to="/settings" aria-current={inSettings ? "page" : undefined}>
            Settings
          </Link>
          <a className="btn small ghost" href="/account">
            Account
          </a>
        </div>
      </header>
      <main className="page" id="main">
        {children}
      </main>
      {palette ? <Palette onClose={() => setPalette(false)} toggleTheme={toggleTheme} /> : null}
    </>
  );
}

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

function Palette({ onClose, toggleTheme }: { onClose: () => void; toggleTheme: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [found, setFound] = useState<TraceSummary[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    if (q.trim().length < 2) return setFound([]);
    const t = setTimeout(() => {
      api
        .traces({ from: Date.now() - 30 * 86_400_000, to: Date.now() + 60_000, q: q.trim(), limit: 6 })
        .then((r) => setFound(r.items))
        .catch(() => setFound([]));
    }, 150);
    return () => clearTimeout(t);
  }, [q]);

  const commands = useMemo<Command[]>(() => {
    const go = (to: string) => () => navigate(to);
    const base: Command[] = [
      ...NAV.map((n) => ({ id: n.path, group: "Go to", label: n.label, run: go(href(n.path)) })),
      { id: "settings", group: "Go to", label: "Settings: providers, models per role, limits", run: go("/settings") },
      { id: "failed", group: "Show", label: "Failed requests", run: go(href("/monitor/traces", { status: "failed" })) },
      { id: "costly", group: "Show", label: "Costliest requests", run: go(href("/monitor/traces", { sort: "costUsd" })) },
      { id: "slow", group: "Show", label: "Slowest answers", run: go(href("/monitor/traces", { sort: "answerMs" })) },
      { id: "compare", group: "Show", label: "Compare code versions", run: go(href("/monitor/traces", { groupBy: "codeVersion", range: "7d" })) },
      { id: "theme", group: "Do", label: "Switch light / dark", run: toggleTheme },
      ...(Object.keys(RANGES) as RangeKey[]).map((k) => ({ id: `range-${k}`, group: "Time range", label: RANGES[k].label, run: () => setParams({ range: k === "24h" ? null : k }) })),
    ];
    const needle = q.toLowerCase().trim();
    const traces: Command[] = found.map((t) => ({ id: t.traceId, group: "Requests", label: t.goal, hint: t.status, run: go(href(`/monitor/traces/${t.traceId}`)) }));
    return [...traces, ...base.filter((c) => !needle || c.label.toLowerCase().includes(needle))];
  }, [q, found, toggleTheme]);

  useEffect(() => setSel(0), [q, found]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  let lastGroup = "";
  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          ref={input}
          value={q}
          placeholder="Go to a screen, find a request by its words or id…"
          aria-label="Command"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(commands.length - 1, s + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter") run(commands[sel]);
          }}
        />
        <ul role="listbox" aria-label="Commands">
          {commands.map((c, i) => {
            const head = c.group !== lastGroup ? <div className="group">{c.group}</div> : null;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {head}
                <li role="option" aria-selected={i === sel} onMouseEnter={() => setSel(i)} onClick={() => run(c)}>
                  <span className={c.group === "Requests" ? "casual" : undefined}>{c.label}</span>
                  {c.hint ? <span className="hint">{c.hint}</span> : null}
                </li>
              </div>
            );
          })}
          {commands.length === 0 ? <li aria-disabled="true">No match. Try a word from the request, or a trace id.</li> : null}
        </ul>
      </div>
    </div>
  );
}
