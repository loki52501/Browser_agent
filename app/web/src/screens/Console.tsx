/**
 * CATS Console at /: everything the old panel did, on the panel API, plus helper cards and cost
 * from the live feed and recent runs from the database. The old panel stays at /legacy until the
 * owner confirms nothing is missing.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { api } from "../api";
import { FRAME_EVENTS, panel, type Outcome } from "../api/panel";
import type { ActiveRunAnalytics, LiveEvent, PanelDashboard, PanelState, TraceSummary } from "../api/types";
import { BrowserView, useNow } from "../components/BrowserView";
import { Empty, ErrorState, Loaded, Seg, Sheet } from "../components/ui";
import {
  channelLabel,
  costOf,
  EMPTY_LIVE,
  filterSteps,
  foldLive,
  helperNumber,
  PHASE_LABEL,
  phaseOf,
  resultLabel,
  resultTone,
  STEP_FILTERS,
  stepsOf,
  TIMELINE_KIND_LABELS,
  type HelperCard,
  type LiveState,
  type Phase,
  type StepFilter,
} from "../lib/console";
import { toneOf } from "../lib/domain";
import { ago, ms, num, usd } from "../lib/format";
import { useLoad } from "../lib/load";
import { href, Link } from "../lib/router";

const EMPTY_DASHBOARD: PanelDashboard = { state: { current: null, queued: [], lastAiRun: null, lastReplay: null }, active: null, history: [], timeline: [] };
const DAY = 86_400_000;

type Current = NonNullable<PanelState["current"]>;
/** Runs a panel action, shows its line and refreshes the dashboard. */
type Act = (fn: () => Promise<Outcome>) => Promise<Outcome>;

/** The panel's dashboard, fetched again after every task event on /events. */
function usePanel(onEvent: (type: string) => void) {
  const [dash, setDash] = useState<PanelDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const seq = useRef(0);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const sync = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await panel.dashboard();
      if (mine !== seq.current) return;
      setDash(next);
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void sync();
    const es = new EventSource("/events");
    es.onopen = () => {
      setConnected(true);
      void sync();
    };
    es.onerror = () => setConnected(false);
    es.onmessage = (msg) => {
      void sync();
      try {
        onEventRef.current((JSON.parse(msg.data) as { type: string }).type);
      } catch {
        // A malformed event still refreshed the dashboard.
      }
    };
    return () => es.close();
  }, [sync]);

  return { dash, error, connected, sync };
}

/** CATScan's live feed: helper cards and cost. */
function useLive(): LiveState {
  const [state, dispatch] = useReducer((s: LiveState, e: LiveEvent) => foldLive(s, e), EMPTY_LIVE);
  useEffect(() => {
    const es = new EventSource("/monitor/api/live");
    es.onmessage = (msg) => {
      try {
        dispatch(JSON.parse(msg.data) as LiveEvent);
      } catch {
        // Skip an event that does not parse.
      }
    };
    return () => es.close();
  }, []);
  return state;
}

function useToast(): [string | null, (line: string) => void] {
  const [line, setLine] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const say = useCallback((next: string) => {
    setLine(next || null);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setLine(null), 4000);
  }, []);
  return [line, say];
}

export function Console() {
  const [nudge, setNudge] = useState(0);
  const [runsTick, setRunsTick] = useState(0);
  const { dash, error, connected, sync } = usePanel((type) => {
    if (FRAME_EVENTS.has(type)) setNudge((n) => n + 1);
    if (type === "task-finished") setRunsTick((n) => n + 1);
  });
  const live = useLive();
  const [toast, say] = useToast();
  const [split, setSplit] = useState(50);

  const d = dash ?? EMPTY_DASHBOARD;
  const cur = d.state.current;
  const phase = phaseOf(cur);
  const steps = stepsOf(cur, d.active);
  const last = steps.at(-1);
  const act = async (fn: () => Promise<Outcome>): Promise<Outcome> => {
    const out = await fn();
    say(out.line);
    void sync();
    return out;
  };

  return (
    <div className="console">
      <h1 className="sr-only">CATS Console</h1>
      <RequestBar phase={phase} connected={connected} toast={toast} act={act} onRun={() => setNudge((n) => n + 1)} />
      {error && !dash ? <ErrorState message={`The panel API did not answer: ${error}`} retry={() => void sync()} /> : null}
      <Banners cur={cur} active={d.active} queued={d.state.queued} act={act} />
      <div className="console-split" style={{ ["--left" as string]: `${split}%` }}>
        <div className="stack">
          <NowSheet cur={cur} active={d.active} phase={phase} live={live} timeline={d.timeline} />
          {cur ? <Helpers cards={live.helpers[cur.taskId]} /> : null}
        </div>
        <Splitter value={split} onChange={setSplit} />
        <BrowserView
          nudge={nudge}
          lastStep={last ? { text: last.text, ms: last.ms } : null}
          busy={Boolean(cur)}
          expanded={split < 40}
          onExpand={() => setSplit((s) => (s < 40 ? 50 : 32))}
          say={say}
        />
      </div>
      <RecentRuns tick={runsTick + live.summaries} history={d.history} state={d.state} live={live} />
    </div>
  );
}

function RequestBar({ phase, connected, toast, act, onRun }: { phase: Phase; connected: boolean; toast: string | null; act: Act; onRun: () => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && t?.tagName !== "INPUT" && t?.tagName !== "TEXTAREA" && t?.tagName !== "SELECT") {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const goal = text.trim();
    if (!goal) return;
    setSending(true);
    if ((await act(() => panel.run(goal))).ok) setText("");
    setSending(false);
    onRun();
  };
  const running = phase.kind !== "idle" && phase.kind !== "finished";
  return (
    <form className="request" onSubmit={submit} aria-label="Ask the agent">
      <span className="live-dot" data-on={connected} title={connected ? "Connected to the app's events" : "Reconnecting to the app"}>
        {connected ? "Live" : "Reconnecting"}
      </span>
      <input
        ref={input}
        className="input request-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Ask the agent to do something, or add to the current task   ( / )"
        aria-label="Message the agent"
        autoComplete="off"
      />
      <button className="btn primary" type="submit" disabled={sending || !text.trim()}>
        Run
      </button>
      <button className="btn" type="button" onClick={() => void act(panel.replay)}>
        Replay last
      </button>
      <button className="btn danger" type="button" disabled={!running} onClick={() => void act(panel.stop)}>
        Stop
      </button>
      <span className="request-toast" role="status" aria-live="polite">
        {toast}
      </span>
    </form>
  );
}

function Banners({ cur, active, queued, act }: { cur: Current | null; active: ActiveRunAnalytics | null; queued: PanelState["queued"]; act: Act }) {
  const [answer, setAnswer] = useState("");
  const open = cur && !cur.finished ? cur : null;
  const approval = active?.approval ?? null;
  const oneTap = approval?.level === "one_tap";
  const sendAnswer = async (e: FormEvent) => {
    e.preventDefault();
    const text = answer.trim();
    if (!text) return;
    if ((await act(() => panel.answer(open?.taskId, text))).ok) setAnswer("");
  };
  return (
    <div className="banners">
      {open?.waitingFor ? (
        <div className="banner" data-tone="needs" role="alert" aria-label="Approval">
          <span className="banner-pill">Needs your approval</span>
          <span className="banner-text casual">{open.waitingFor}</span>
          <span className="banner-actions">
            {oneTap && approval ? (
              <>
                <button className="btn primary small" onClick={() => void act(() => panel.decide(approval.approvalId, "approve"))}>
                  Approve
                </button>
                <button className="btn danger small" onClick={() => void act(() => panel.decide(approval.approvalId, "deny"))}>
                  Deny
                </button>
              </>
            ) : approval?.approvalUrl ? (
              <a className="btn small" href={approval.approvalUrl} target="_blank" rel="noopener">
                Open approval page
              </a>
            ) : null}
          </span>
        </div>
      ) : null}
      {open?.waitingQuestion ? (
        <form className="banner" data-tone="needs" role="status" aria-label="Question" onSubmit={sendAnswer}>
          <span className="banner-pill">The agent asks</span>
          <span className="banner-text casual">{open.waitingQuestion}</span>
          <span className="banner-actions">
            <input className="input" value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" aria-label="Your answer" />
            <button className="btn primary small" type="submit" disabled={!answer.trim()}>
              Send answer
            </button>
          </span>
        </form>
      ) : null}
      {open?.handoff ? (
        <div className="banner" data-tone="needs" role="alert" aria-label="Hand-off">
          <span className="banner-pill">Needs you in the browser</span>
          <span className="banner-text casual">{open.handoff.reason || "The agent needs you to finish a step in the browser."}</span>
          <span className="banner-actions">
            <a className="btn primary small" href={open.handoff.portalUrl || "#"} target="_blank" rel="noopener">
              Open the portal
            </a>
          </span>
        </div>
      ) : null}
      {queued.length > 0 ? (
        <div className="queue" aria-label="Queued tasks">
          <span className="queue-label">{queued.length} queued</span>
          {queued.slice(0, 6).map((q) => (
            <span key={q.taskId} className="tag queue-item" title={q.goal}>
              {channelLabel(q.channel)}: <span className="casual">{q.goal}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PhaseStatus({ phase }: { phase: Phase }) {
  if (phase.kind === "idle") return null;
  if (phase.kind === "finished") {
    return (
      <span className="status" data-tone={resultTone(phase.status)}>
        {resultLabel(phase.status)}
      </span>
    );
  }
  return (
    <span className="status" data-tone={phase.kind === "running" ? "running" : "needs"}>
      {PHASE_LABEL[phase.kind]}
    </span>
  );
}

type Tab = "steps" | "timeline" | "memory";

function NowSheet({ cur, active, phase, live, timeline }: { cur: Current | null; active: ActiveRunAnalytics | null; phase: Phase; live: LiveState; timeline: PanelDashboard["timeline"] }) {
  const [tab, setTab] = useState<Tab>("steps");
  const steps = stepsOf(cur, active);
  const retrievals = active?.retrievals ?? [];
  const notes = cur?.notes ?? { criteria: [], checked: [], next: null };
  const memoryCount = retrievals.length + notes.criteria.length + notes.checked.length + (notes.next ? 1 : 0);
  return (
    <section className="sheet now" aria-label="Now">
      <div className="now-head">
        <div className="now-badges">
          {cur ? (
            <>
              <span className="tag">{cur.mode === "replay" ? "Replay" : "AI run"}</span>
              <span className="tag">{channelLabel(cur.channel)}</span>
              <PhaseStatus phase={phase} />
              <Link className="now-trace" to={href(`/monitor/traces/${encodeURIComponent(cur.taskId)}`)}>
                Open in CATScan
              </Link>
            </>
          ) : (
            <span className="muted">Idle</span>
          )}
        </div>
        <h2 className={cur ? "now-goal casual" : "now-goal muted"} title={cur?.goal}>
          {cur ? cur.goal : "Waiting for a task…"}
        </h2>
        {cur ? <Notes notes={notes} /> : null}
      </div>
      <Kpis cur={cur} active={active} cost={cur ? costOf(live, cur.taskId) : null} />
      <div className="tabs" role="tablist">
        {(
          [
            ["steps", "Steps", steps.length],
            ["timeline", "Timeline", timeline.length],
            ["memory", "Memory", memoryCount],
          ] as const
        ).map(([id, label, count]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
            {label} <span className="count">{count}</span>
          </button>
        ))}
      </div>
      {tab === "steps" ? <Steps steps={steps} /> : tab === "timeline" ? <Timeline items={timeline} /> : <Memory cur={cur} retrievals={retrievals} notes={notes} />}
      {cur?.finished ? (
        <div className="notice now-summary" data-tone={resultTone(cur.finished.status)} role="status">
          <b>{resultLabel(cur.finished.status)}</b> after {ms(cur.finished.ms)} and {cur.finished.turns} {cur.finished.turns === 1 ? "turn" : "turns"}. <span className="casual">{cur.finished.summary}</span>
        </div>
      ) : null}
    </section>
  );
}

function Notes({ notes }: { notes: Current["notes"] }) {
  if (notes.criteria.length + notes.checked.length === 0 && !notes.next) return null;
  return (
    <dl className="notes">
      {notes.criteria.length ? (
        <>
          <dt>Criteria</dt>
          <dd>
            <ul>
              {notes.criteria.map((c) => (
                <li key={c} className="casual">
                  {c}
                </li>
              ))}
            </ul>
          </dd>
        </>
      ) : null}
      {notes.checked.length ? (
        <>
          <dt>Checked</dt>
          <dd>
            <ul>
              {notes.checked.map((c, i) => (
                <li key={i} className="casual">
                  {c}
                </li>
              ))}
            </ul>
          </dd>
        </>
      ) : null}
      {notes.next ? (
        <>
          <dt>Next</dt>
          <dd className="casual">{notes.next}</dd>
        </>
      ) : null}
    </dl>
  );
}

function Bar({ parts, title }: { parts: Array<{ value: number; color: string }>; title: string }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  return (
    <div className="mini-bar" title={title}>
      {parts.map((p, i) => (
        <i key={i} style={{ width: total > 0 ? `${(p.value / total) * 100}%` : 0, background: p.color }} />
      ))}
    </div>
  );
}

function Elapsed({ cur, active }: { cur: Current | null; active: ActiveRunAnalytics | null }) {
  const now = useNow(100);
  const aiMs = active?.aiLatencyMs ?? 0;
  const stepMs = active?.stepLatencyMs ?? 0;
  const elapsed = !cur ? 0 : cur.finished ? cur.finished.ms : Math.max(0, now - cur.startedAt);
  const sub = !cur
    ? "Idle"
    : cur.finished
      ? `${resultLabel(cur.finished.status)} after ${cur.finished.turns} ${cur.finished.turns === 1 ? "turn" : "turns"}`
      : `Model ${ms(aiMs)}, browser ${ms(stepMs)}`;
  return (
    <div className="metric">
      <div className="label">Elapsed</div>
      <div className="value">{(elapsed / 1000).toFixed(1)} s</div>
      <div className="sub">{sub}</div>
      <Bar
        title="Model time against browser time"
        parts={[
          { value: aiMs, color: "var(--l-ai)" },
          { value: stepMs, color: "var(--l-tools)" },
        ]}
      />
    </div>
  );
}

function Kpis({ cur, active, cost }: { cur: Current | null; active: ActiveRunAnalytics | null; cost: number | null }) {
  const aiCalls = cur?.aiCalls ?? 0;
  const aiMs = active?.aiLatencyMs ?? 0;
  const model = active?.model ?? (cur?.mode === "replay" ? "Replay, no model" : "Waiting for the first call");
  const tok = active?.tokens ?? { input: 0, output: 0, cacheRead: 0 };
  const cachePct = tok.input + tok.cacheRead > 0 ? Math.round((tok.cacheRead / (tok.input + tok.cacheRead)) * 100) : 0;
  const steps = cur ? stepsOf(cur, active) : [];
  const sc = active?.stepCounts ?? { total: steps.length, ok: steps.filter((s) => s.ok).length, failed: steps.filter((s) => !s.ok).length, unknown: 0 };
  return (
    <div className="metrics kpis">
      <Elapsed cur={cur} active={active} />
      <div className="metric" title={`${aiCalls} model calls over ${cur?.turns ?? 0} turns`}>
        <div className="label">Model calls</div>
        <div className="value" data-tone={cur?.mode === "replay" && aiCalls === 0 ? "done" : undefined}>
          {num(aiCalls)}
        </div>
        <div className="sub" title={model}>
          {!cur ? "No model calls yet" : aiCalls > 0 ? `${ms(aiMs / aiCalls)} per call, ${cur.turns} ${cur.turns === 1 ? "turn" : "turns"}` : model}
        </div>
      </div>
      <div className="metric" title={`${num(tok.input)} in, ${num(tok.output)} out, ${num(tok.cacheRead)} read from cache`}>
        <div className="label">Tokens and cost</div>
        <div className="value">
          {num(tok.input + tok.output)} <span className="kpi-cost">{cur ? usd(cost ?? 0) : ""}</span>
        </div>
        <div className="sub">{cur ? `${cachePct} % read from cache` : "Nothing sent yet"}</div>
      </div>
      <div className="metric">
        <div className="label">Steps</div>
        <div className="value">
          {sc.ok} of {sc.total}
        </div>
        <div className="sub">{sc.failed > 0 ? `${sc.failed} failed${sc.unknown > 0 ? `, ${sc.unknown} unknown` : ""}` : sc.total > 0 ? "All passed" : "No steps yet"}</div>
        <Bar
          title="Passed, failed and unknown steps"
          parts={[
            { value: sc.ok, color: "var(--sage)" },
            { value: sc.failed, color: "var(--brick)" },
            { value: sc.unknown, color: "var(--saffron)" },
          ]}
        />
      </div>
    </div>
  );
}

function Steps({ steps }: { steps: ReturnType<typeof stepsOf> }) {
  const [filter, setFilter] = useState<StepFilter>("all");
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterSteps(steps, filter, search), [steps, filter, search]);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow]);
  const maxMs = Math.max(200, ...shown.map((s) => s.ms || 0));
  return (
    <div role="tabpanel" aria-label="Steps">
      <div className="filters console-filters">
        <Seg label="Show steps" value={filter} options={STEP_FILTERS} onChange={setFilter} />
        <input className="input" type="search" placeholder="Filter steps" aria-label="Filter steps" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
        </label>
      </div>
      <div className="scroll" ref={box}>
        {shown.length === 0 ? (
          <Empty title={steps.length === 0 ? "No steps yet" : "No steps match this filter"}>{steps.length === 0 ? "Steps show up here as the agent works." : null}</Empty>
        ) : (
          <ol className="step-list">
            {shown.map((s) => {
              const n = steps.indexOf(s) + 1;
              return (
                <li key={n} data-status={s.status}>
                  <span className="num muted">{n}</span>
                  <span className="tag mono" title={`Turn ${s.turn || 1}`}>
                    T{s.turn || 1}
                  </span>
                  <span className="tag mono" data-action={s.action}>
                    {s.action}
                  </span>
                  <span className="step-text" title={s.text}>
                    {s.text}
                  </span>
                  <span className="step-ms num">{ms(s.ms)}</span>
                  <span className="track" aria-hidden="true">
                    <i style={{ width: `${Math.max(8, Math.round(((s.ms || 0) / maxMs) * 100))}%` }} />
                  </span>
                  <span className="status" data-tone={s.status === "ok" ? "done" : s.status === "failed" ? "failed" : "needs"}>
                    {s.status === "ok" ? "ok" : s.status === "failed" ? "failed" : "unknown"}
                  </span>
                  {s.error ? <span className="step-error">{s.error}</span> : null}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function Timeline({ items }: { items: PanelDashboard["timeline"] }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [items]);
  return (
    <div role="tabpanel" aria-label="Timeline" className="scroll" ref={box}>
      {items.length === 0 ? (
        <Empty title="Nothing yet">Every model call, step and approval shows up here in order.</Empty>
      ) : (
        <ol className="event-list">
          {items.map((it) => (
            <li key={it.id} data-status={it.status}>
              <span className="mono muted">{clock.format(it.at)}</span>
              <span className="tag" data-tone={it.status === "fail" ? "failed" : it.status === "warn" ? "needs" : it.status === "ok" ? "done" : undefined}>
                {TIMELINE_KIND_LABELS[it.kind] ?? it.kind}
              </span>
              <span className="event-main">
                <span>{it.title}</span>
                {it.detail ? <span className="muted event-detail">{it.detail}</span> : null}
              </span>
              <span className="num muted">{it.ms !== undefined ? ms(it.ms) : ""}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Memory({ cur, retrievals, notes }: { cur: Current | null; retrievals: ActiveRunAnalytics["retrievals"]; notes: Current["notes"] }) {
  const latest = retrievals.at(-1) ?? null;
  const r = latest ?? cur?.retrieval ?? null;
  const notesTotal = notes.criteria.length + notes.checked.length + (notes.next ? 1 : 0);
  return (
    <div role="tabpanel" aria-label="Memory" className="scroll memory">
      <h3>
        What the agent recognised on this page{" "}
        <span className="tag" data-tone={r ? (r.cacheHit ? "done" : undefined) : undefined}>
          {r ? (r.cacheHit ? "Reused" : "Fresh lookup") : "Idle"}
        </span>
      </h3>
      <dl className="kv">
        <dt>Site</dt>
        <dd className="mono" title={latest?.url}>
          {r?.site ?? "–"}
        </dd>
        <dt>Page type and phase</dt>
        <dd>{r ? `${r.pageType} / ${r.phase}` : "–"}</dd>
        <dt>Memory used</dt>
        <dd>{r ? `${r.packedCount} items, ${num(r.totalTokens)} tokens` : "–"}</dd>
      </dl>
      {latest?.tags.length ? (
        <p className="tag-cloud">
          {latest.tags.map((t) => (
            <span key={t} className="tag mono">
              {t}
            </span>
          ))}
        </p>
      ) : null}
      <h3>
        Goals, checked facts and next step <span className="count">{notesTotal}</span>
      </h3>
      {notesTotal === 0 ? (
        <p className="muted">No notes yet.</p>
      ) : (
        <ul className="note-list">
          {notes.criteria.map((c) => (
            <li key={`c-${c}`}>
              <span className="tag">Criteria</span> <span className="casual">{c}</span>
            </li>
          ))}
          {notes.checked.map((c, i) => (
            <li key={`k-${i}`}>
              <span className="tag" data-tone="done">
                Checked
              </span>{" "}
              <span className="casual">{c}</span>
            </li>
          ))}
          {notes.next ? (
            <li>
              <span className="tag" data-tone="needs">
                Next
              </span>{" "}
              <span className="casual">{notes.next}</span>
            </li>
          ) : null}
        </ul>
      )}
      <h3>Memory lookups by turn</h3>
      {retrievals.length === 0 ? (
        <p className="muted">No lookups yet.</p>
      ) : (
        <ul className="note-list">
          {retrievals.map((x, i) => (
            <li key={i}>
              <span className="tag mono">Turn {x.turn}</span> {x.site}, {x.pageType} / {x.phase}, {x.packedCount} items, {num(x.totalTokens)} tokens{x.cacheHit ? ", reused" : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Helpers({ cards }: { cards: Record<string, HelperCard> | undefined }) {
  const list = Object.values(cards ?? {}).sort((a, b) => helperNumber(a.agent) - helperNumber(b.agent));
  if (list.length === 0) return null;
  const running = list.filter((c) => c.status === "running").length;
  return (
    <Sheet title="Helpers" aside={running ? `${running} running` : `${list.length} finished`}>
      <div className="helper-cards">
        {list.map((c) => (
          <article key={c.agent} className="helper-card" aria-label={`Helper ${helperNumber(c.agent)}`}>
            <header>
              <b className="mono">{helperNumber(c.agent)}</b>
              <span className="status" data-tone={toneOf(c.status)}>
                {c.status === "running" ? (c.step ? `${c.step}` : "starting") : c.status}
              </span>
              <span className="muted nowrap">{ago(c.at)}</span>
            </header>
            <p className="casual helper-brief" title={c.brief}>
              {c.brief || "–"}
            </p>
            {c.screenshotUrl ? <img className="shot" src={c.screenshotUrl} alt={`Helper ${helperNumber(c.agent)}'s latest screenshot`} loading="lazy" /> : null}
          </article>
        ))}
      </div>
    </Sheet>
  );
}

function Splitter({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const clamp = (v: number) => Math.min(72, Math.max(28, v));
  const down = (e: PointerEvent<HTMLDivElement>) => {
    const parent = e.currentTarget.parentElement;
    if (!parent) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = parent.getBoundingClientRect();
    const move = (ev: globalThis.PointerEvent) => onChange(clamp(((ev.clientX - rect.left) / rect.width) * 100));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") onChange(clamp(value - 2));
    else if (e.key === "ArrowRight") onChange(clamp(value + 2));
  };
  return (
    <div
      className="splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the task and browser panes"
      aria-valuenow={Math.round(value)}
      aria-valuemin={28}
      aria-valuemax={72}
      tabIndex={0}
      onPointerDown={down}
      onKeyDown={key}
    />
  );
}

/** Runs from the database (they survive a restart), each opening its trace in CATScan. */
function RecentRuns({ tick, history, state, live }: { tick: number; history: PanelDashboard["history"]; state: PanelState; live: LiveState }) {
  const runs = useLoad(() => api.traces({ from: Date.now() - 30 * DAY, to: Date.now() + 60_000, limit: 15 }), [tick]);
  const byTask = useMemo(() => new Map(history.map((h) => [h.taskId, h])), [history]);
  const ai = state.lastAiRun;
  const rep = state.lastReplay;
  const compare = ai
    ? `The last AI run took ${ms(ai.ms)}, with ${ai.aiCalls} model calls over ${ai.turns} turns.${rep ? ` The last replay took ${ms(rep.ms)} with no model calls.` : " Replay it to compare."}`
    : rep
      ? `The last replay took ${ms(rep.ms)} with no model calls.`
      : "Finish an AI run and a replay to compare them here.";
  return (
    <Sheet
      title="Recent runs"
      flush
      aside={
        <>
          <span>{compare}</span>
          <Link to={href("/monitor/traces")}>All in CATScan</Link>
        </>
      }
    >
      <Loaded load={runs} rows={4}>
        {(r) =>
          r.items.length === 0 ? (
            <Empty title="No runs yet">Finished requests show up here, and stay after a restart.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data runs">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Mode</th>
                    <th>Channel</th>
                    <th>Goal</th>
                    <th>Result</th>
                    <th className="num">Steps</th>
                    <th className="num">Model calls</th>
                    <th className="num">Tokens</th>
                    <th className="num">Cost</th>
                    <th className="num">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {r.items.map((t) => (
                    <RunRow key={t.traceId} t={t} run={byTask.get(t.taskId ?? t.traceId)} cost={live.summaryCost[t.traceId] ?? t.costUsd} />
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Loaded>
    </Sheet>
  );
}

function RunRow({ t, run, cost }: { t: TraceSummary; run: PanelDashboard["history"][number] | undefined; cost: number }) {
  const tokens = t.tokens.input + t.tokens.output;
  return (
    <tr>
      <td className="nowrap muted">{ago(t.startedAt)}</td>
      <td>{run ? (run.mode === "replay" ? "Replay" : "AI") : "–"}</td>
      <td className="nowrap">{t.channel ? channelLabel(t.channel) : "–"}</td>
      <td className="goal">
        <Link className="casual" to={href(`/monitor/traces/${encodeURIComponent(t.traceId)}`)} title={t.goal}>
          {t.goal || "(no goal)"}
        </Link>
      </td>
      <td>
        <span className="status" data-tone={t.status === "running" ? "running" : resultTone(t.status) === "neutral" ? toneOf(t.status) : resultTone(t.status)}>
          {t.status === "running" ? "Running" : resultLabel(t.status)}
        </span>
      </td>
      <td className="num">{run ? (run.failedSteps > 0 ? `${run.stepCount} (${run.failedSteps} failed)` : run.stepCount) : "–"}</td>
      <td className="num">{num(t.llmCalls)}</td>
      <td className="num">{num(tokens)}</td>
      <td className="num">{usd(cost)}</td>
      <td className="num">{ms(t.wallMs)}</td>
    </tr>
  );
}
