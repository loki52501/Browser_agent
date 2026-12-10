import { api } from "../api";
import type { ScriptDetailResponse, ScriptRow, SpanRecord } from "../api/types";
import { Distribution } from "../components/Charts";
import { CodeView, JsonView } from "../components/Code";
import { DataTable } from "../components/DataTable";
import { Empty, Loaded, Metrics, PageHead, Sheet, Status, Tag } from "../components/ui";
import { toneOf } from "../lib/domain";
import { ms, num, pct, plural, when } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, Link, setParams, useLocation } from "../lib/router";

const OUTCOME_WORDS: Record<string, string> = {
  ok: "finished",
  paused_for_approval: "stopped for your approval",
  blocked: "blocked by the gate",
  needs_handoff: "needed a hand-off",
  cancelled: "cancelled",
  error: "error",
  timeout: "hit the 90 s limit",
  call_cap: "hit the 40-call limit",
  memory: "hit the memory limit",
  unknown: "outcome unknown (restart)",
};

const toneColor = (o: string) => ({ done: "var(--sage)", needs: "var(--saffron)", failed: "var(--brick)", running: "var(--running)", neutral: "var(--glue)" })[toneOf(o)];

export function Scripts() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const outcome = loc.params.get("outcome") ?? undefined;
  const load = useLoad(() => api.scripts({ ...toRange(key), outcome, limit: 200 }), [key, outcome]);
  return (
    <>
      <PageHead title="Scripts" sub="Every run_script the lead wrote: the request behind it, the code, the calls it made and how it ended. Do scripts save turns?" />
      <Loaded load={load} rows={10}>
        {(d) => {
          const total = Object.values(d.outcomes).reduce((a, b) => a + b, 0);
          if (total === 0)
            return (
              <Sheet>
                <Empty title={`No scripts ${RANGES[key].label.toLowerCase()}`}>The lead writes a script when one turn can do the work of several. Pick a longer range to see earlier ones.</Empty>
              </Sheet>
            );
          const saved = d.turnsWithoutScript.p50 - d.turnsWithScript.p50;
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Scripts", value: num(total), sub: `${num(d.items.length)} listed below`, to: href("/monitor/traces", { tool: "run_script" }) },
                  { label: "Finished", value: pct((d.outcomes.ok ?? 0) / total), sub: `${num(total - (d.outcomes.ok ?? 0))} stopped early`, to: href("/monitor/scripts", { outcome: "ok" }) },
                  { label: "Turns with a script, p50", value: num(d.turnsWithScript.p50), sub: `p95 ${num(d.turnsWithScript.p95)}, ${plural(d.turnsWithScript.count, "request")}`, to: href("/monitor/traces", { scripts: "with" }) },
                  { label: "Turns without, p50", value: num(d.turnsWithoutScript.p50), sub: `p95 ${num(d.turnsWithoutScript.p95)}, ${plural(d.turnsWithoutScript.count, "request")}`, to: href("/monitor/traces", { scripts: "without" }) },
                  { label: "Turns saved, p50", value: saved > 0 ? num(saved) : "none", sub: "finished requests only; mixes request kinds" },
                ]}
              />
              <Sheet title="How scripts ended" aside="click an outcome to filter">
                <Distribution
                  parts={Object.entries(d.outcomes)
                    .sort((a, b) => b[1] - a[1])
                    .map(([o, n]) => ({ name: OUTCOME_WORDS[o] ?? o, value: n, color: toneColor(o), to: href("/monitor/scripts", { outcome: o }) }))}
                />
              </Sheet>
              <div className="filters" style={{ marginBottom: 0 }}>
                <select className="select" aria-label="Outcome" value={outcome ?? ""} onChange={(e) => setParams({ outcome: e.target.value || null })}>
                  <option value="">Any outcome</option>
                  {Object.keys(OUTCOME_WORDS).map((o) => (
                    <option key={o} value={o}>
                      {OUTCOME_WORDS[o]}
                    </option>
                  ))}
                </select>
              </div>
              <Sheet flush>
                <DataTable<ScriptRow>
                  label="Scripts"
                  rows={d.items}
                  rowKey={(s) => s.spanId}
                  rowHref={(s) => href(`/monitor/scripts/${s.spanId}`)}
                  defaultSort={{ key: "startedAt", order: "desc" }}
                  exportName="scripts"
                  exportRow={(s) => ({ ...s, startedAt: new Date(s.startedAt).toISOString() })}
                  columns={[
                    { key: "startedAt", label: "Started", sort: (s) => s.startedAt, render: (s) => <span className="mono nowrap">{when(s.startedAt)}</span> },
                    { key: "request", label: "Asked", className: "goal", render: (s) => <span className="casual" title={s.request}>{s.request}</span> },
                    { key: "purpose", label: "Script purpose", render: (s) => <Link to={href(`/monitor/scripts/${s.spanId}`)}>{s.purpose}</Link> },
                    { key: "outcome", label: "Outcome", sort: (s) => s.outcome, render: (s) => <Status value={s.outcome} label={OUTCOME_WORDS[s.outcome] ?? s.outcome} /> },
                    { key: "durationMs", label: "Time", num: true, sort: (s) => s.durationMs, render: (s) => ms(s.durationMs) },
                    { key: "calls", label: "Calls", num: true, sort: (s) => s.calls, render: (s) => num(s.calls) },
                    { key: "lines", label: "Lines", num: true, sort: (s) => s.lines, render: (s) => num(s.lines) },
                    {
                      key: "primitives",
                      label: "Primitives",
                      render: (s) => (
                        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
                          {Object.entries(s.primitives).map(([p, n]) => (
                            <Tag key={p} mono>
                              {p}
                              {n > 1 ? ` ×${n}` : ""}
                            </Tag>
                          ))}
                        </span>
                      ),
                    },
                  ]}
                />
              </Sheet>
            </div>
          );
        }}
      </Loaded>
    </>
  );
}

export function ScriptPage({ id }: { id: string }) {
  const load = useLoad(() => api.script(id), [id]);
  return (
    <>
      <Link className="crumb" to={href("/monitor/scripts")}>
        ‹ Scripts
      </Link>
      <Loaded load={load} rows={12}>
        {(d) => <ScriptView d={d} />}
      </Loaded>
    </>
  );
}

/** Calls that share a start (within 50 ms) ran side by side under `parallel`. */
function parallelMarks(calls: SpanRecord[]): string[] {
  return calls.map((c, i) => {
    const par = Boolean(c.attrs.parallel);
    if (!par) return "";
    const prevPar = i > 0 && calls[i - 1]!.attrs.parallel && Math.abs(calls[i - 1]!.startedAt - c.startedAt) < 50;
    const nextPar = i < calls.length - 1 && calls[i + 1]!.attrs.parallel && Math.abs(calls[i + 1]!.startedAt - c.startedAt) < 50;
    return !prevPar && nextPar ? "┌" : prevPar && nextPar ? "│" : prevPar ? "└" : "";
  });
}

function ScriptView({ d }: { d: ScriptDetailResponse }) {
  const s = d.script;
  const marks = parallelMarks(d.calls);
  const trace = (spanId: string) => href(`/monitor/traces/${s.traceId}`, { span: spanId });
  return (
    <div className="stack">
      <div>
        <div className="split">
          <h1 className="trace-title">
            <span className="mono">run_script</span> {s.purpose}
          </h1>
        </div>
        <div className="trace-meta">
          <Status value={s.outcome} label={OUTCOME_WORDS[s.outcome] ?? s.outcome} />
          <span className="mono">{ms(s.durationMs)}</span>
          <span>{plural(s.calls, "call")}</span>
          <span className="mono">{when(s.startedAt)}</span>
          <span>
            asked: <Link to={href(`/monitor/traces/${s.traceId}`)} className="goal-quote">{s.request}</Link>
          </span>
        </div>
      </div>
      <div className="script-grid">
        <Sheet title="Code" aside={`${s.lines} lines`} flush>
          <div style={{ padding: 10 }}>
            <CodeView code={s.code} />
          </div>
        </Sheet>
        <Sheet title="Calls" aside="in the order they started; brackets ran side by side" flush>
          {d.calls.length === 0 ? (
            <Empty title="No calls">The script ended before its first call.</Empty>
          ) : (
            <ol className="calls" aria-label="Script calls">
              {d.calls.map((c, i) => (
                <li key={c.spanId}>
                  <span className="num muted">{i + 1}</span>
                  <span className="par" aria-label={marks[i] ? "side by side" : undefined}>{marks[i]}</span>
                  <Link to={trace(c.spanId)} className="mono" title="Open this call in its trace">
                    {c.name}
                    {c.site ? <span className="muted"> {c.site}</span> : null}
                  </Link>
                  <span className="num">{ms(c.durationMs)}</span>
                  <Status value={c.status} />
                </li>
              ))}
            </ol>
          )}
        </Sheet>
      </div>
      <div className="grid two">
        <Sheet title="Returned">{d.returned ? <JsonView value={tryParse(d.returned)} label="Returned value" /> : <span className="muted">Nothing: the script stopped before it returned. {d.calls.find((c) => c.error)?.error ?? ""}</span>}</Sheet>
        <Sheet title="Limits used">
          <dl className="kv">
            <dt>Time</dt>
            <dd className="mono">
              {ms(d.limits.usedMs)} of {ms(d.limits.wallMs)}
            </dd>
            <dt>Calls</dt>
            <dd className="mono">
              {d.limits.usedCalls} of {d.limits.maxCalls}
            </dd>
          </dl>
          <hr className="rule" />
          <Link className="btn" to={trace(s.spanId)}>
            Open the turn that wrote it
          </Link>
        </Sheet>
      </div>
    </div>
  );
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
