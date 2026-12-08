import { api } from "../api";
import type { ModelRow, SpanRecord } from "../api/types";
import { Columns } from "../components/Charts";
import { DataTable } from "../components/DataTable";
import { Empty, Loaded, Metrics, PageHead, Sheet, Tag } from "../components/ui";
import { roleColor, roleLabel } from "../lib/domain";
import { ms, num, pct, tokens, usd, when } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, Link, useLocation } from "../lib/router";

const totalIn = (s: SpanRecord) => (s.tokens ? s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite : 0);

function SpanList({ spans, metric }: { spans: SpanRecord[]; metric: "size" | "time" }) {
  return (
    <DataTable<SpanRecord>
      label={metric === "size" ? "Largest calls" : "Slowest calls"}
      rows={spans}
      rowKey={(s) => s.spanId}
      rowHref={(s) => href(`/monitor/traces/${s.traceId}`, { span: s.spanId })}
      exportName={metric === "size" ? "largest-model-calls" : "slowest-model-calls"}
      exportRow={(s) => ({ spanId: s.spanId, traceId: s.traceId, purpose: s.name, model: s.model, durationMs: s.durationMs, ...s.tokens, costUsd: s.costUsd })}
      columns={[
        { key: "when", label: "When", render: (s) => <span className="mono nowrap">{when(s.startedAt)}</span> },
        { key: "purpose", label: "Purpose", render: (s) => <span className="mono">{s.name}</span> },
        { key: "model", label: "Model", render: (s) => <span className="mono graphite">{s.model}</span> },
        metric === "size"
          ? { key: "in", label: "Input tokens", num: true, render: (s) => tokens(totalIn(s)) }
          : { key: "time", label: "Time", num: true, render: (s) => ms(s.durationMs) },
        { key: "cost", label: "Cost", num: true, render: (s) => usd(s.costUsd) },
      ]}
    />
  );
}

export function Models() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const load = useLoad(() => api.models(toRange(key)), [key]);
  return (
    <>
      <PageHead title="Models" sub="Every model call by role and model: tokens, cost, time and how the reply ended. Which model and effort per role; whether the prompt cache works; whether context grows too fast." />
      <Loaded load={load} rows={12}>
        {(d) => {
          if (d.rows.length === 0)
            return (
              <Sheet>
                <Empty title={`No model calls ${RANGES[key].label.toLowerCase()}`}>Pick a longer range at the top.</Empty>
              </Sheet>
            );
          const calls = d.rows.reduce((a, r) => a + r.calls, 0);
          const cost = d.rows.reduce((a, r) => a + r.costUsd, 0);
          const t = d.rows.reduce((a, r) => ({ i: a.i + r.tokens.input, r: a.r + r.tokens.cacheRead, w: a.w + r.tokens.cacheWrite, o: a.o + r.tokens.output }), { i: 0, r: 0, w: 0, o: 0 });
          const maxTokens = d.rows.reduce((a, r) => a + (r.stopReasons.max_tokens ?? 0), 0);
          const errors = d.rows.reduce((a, r) => a + r.errors, 0);
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Model calls", value: num(calls), sub: `${num(errors)} failed`, to: href("/monitor/traces", { errorsIn: errors ? "ai" : null, sort: "llmCalls" }) },
                  { label: "Cost", value: usd(cost), sub: `${usd(cost / (calls || 1))} per call`, to: href("/monitor/traces", { sort: "costUsd" }) },
                  { label: "Cache hit", value: pct(t.r / (t.i + t.r + t.w || 1)), sub: `${tokens(t.r)} of ${tokens(t.i + t.r + t.w)} input tokens` },
                  { label: "Output tokens", value: tokens(t.o), sub: `${tokens(t.w)} written to cache` },
                  { label: "Cut off at max tokens", value: num(maxTokens), sub: "replies that ran out of room" },
                ]}
              />
              <Sheet title="By role and model" aside="click a row for its requests" flush>
                <DataTable<ModelRow>
                  label="Models by role"
                  rows={d.rows}
                  rowKey={(r) => `${r.role}|${r.model}`}
                  rowHref={(r) => href("/monitor/traces", { role: r.role, model: r.model, sort: "costUsd" })}
                  defaultSort={{ key: "cost", order: "desc" }}
                  exportName="models"
                  exportRow={(r) => ({ role: r.role, providerId: r.providerId, model: r.model, calls: r.calls, errors: r.errors, ...r.tokens, costUsd: r.costUsd, p50Ms: r.latency.p50, p95Ms: r.latency.p95, cacheHitRate: r.cacheHitRate, stopReasons: r.stopReasons })}
                  columns={[
                    { key: "role", label: "Role", sort: (r) => r.role, render: (r) => <span className="layer-tag"><i style={{ background: roleColor(r.role) }} />{roleLabel(r.role)}</span> },
                    { key: "model", label: "Model", sort: (r) => r.model, render: (r) => <span className="mono">{r.model}</span> },
                    { key: "calls", label: "Calls", num: true, sort: (r) => r.calls, render: (r) => num(r.calls) },
                    { key: "errors", label: "Errors", num: true, sort: (r) => r.errors, render: (r) => (r.errors ? <span style={{ color: "var(--brick)" }}>{r.errors}</span> : <span className="muted">0</span>) },
                    { key: "in", label: "Fresh in", num: true, sort: (r) => r.tokens.input, render: (r) => tokens(r.tokens.input) },
                    { key: "read", label: "Cache read", num: true, sort: (r) => r.tokens.cacheRead, render: (r) => tokens(r.tokens.cacheRead) },
                    { key: "write", label: "Cache write", num: true, sort: (r) => r.tokens.cacheWrite, render: (r) => tokens(r.tokens.cacheWrite) },
                    { key: "out", label: "Output", num: true, sort: (r) => r.tokens.output, render: (r) => tokens(r.tokens.output) },
                    { key: "hit", label: "Cache hit", num: true, sort: (r) => r.cacheHitRate, render: (r) => pct(r.cacheHitRate) },
                    { key: "cost", label: "Cost", num: true, sort: (r) => r.costUsd, render: (r) => usd(r.costUsd) },
                    { key: "p50", label: "p50", num: true, sort: (r) => r.latency.p50, render: (r) => ms(r.latency.p50) },
                    { key: "p95", label: "p95", num: true, sort: (r) => r.latency.p95, render: (r) => ms(r.latency.p95) },
                    {
                      key: "stop",
                      label: "Stop reasons",
                      render: (r) => (
                        <span style={{ display: "inline-flex", gap: 4 }}>
                          {Object.entries(r.stopReasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => (
                            <Tag key={k} mono tone={k === "max_tokens" || k === "error" ? "failed" : undefined}>{`${k} ${n}`}</Tag>
                          ))}
                        </span>
                      ),
                    },
                  ]}
                />
              </Sheet>
              <Sheet title="Lead's input tokens by turn" aside="p50 bar, p95 behind it: does the context grow too fast?">
                <Columns items={d.inputByTurn.map((r) => ({ label: String(r.turn), value: r.p50, high: r.p95 }))} fmt={(v) => tokens(v)} />
              </Sheet>
              <div className="grid two">
                <Sheet title="Largest calls" flush>
                  <SpanList spans={d.largest} metric="size" />
                </Sheet>
                <Sheet title="Slowest calls" flush>
                  <SpanList spans={d.slowest} metric="time" />
                </Sheet>
              </div>
              <p className="muted" style={{ margin: 0 }}>
                Change a role's model on <Link to="/settings">Settings</Link>; compare before and after on <Link to={href("/monitor/traces", { groupBy: "settingsHash" })}>Traces grouped by model settings</Link>.
              </p>
            </div>
          );
        }}
      </Loaded>
    </>
  );
}
