import { api } from "../api";
import type { ToolsResponse } from "../api/types";
import { Distribution } from "../components/Charts";
import { DataTable } from "../components/DataTable";
import { CellBar, Empty, Loaded, Metrics, PageHead, Sheet, Status } from "../components/ui";
import { ms, num, pct } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, useLocation } from "../lib/router";

type ToolRow = ToolsResponse["tools"][number];
type SiteRow = ToolsResponse["sites"][number];

const HELPER_COLORS: Record<string, string> = { done: "var(--sage)", blocked: "var(--saffron)", stalled: "var(--saffron)", memory: "var(--l-store)", timeout: "var(--brick)", failed: "var(--brick)", cancelled: "var(--glue)" };

export function Tools() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const load = useLoad(() => api.tools(toRange(key)), [key]);
  return (
    <>
      <PageHead title="Tools" sub="What the agents did: every tool, the safety gate's decisions, approvals, helpers, seek, and how each site behaves. Which tool or site to fix; how many helpers are worth running." />
      <Loaded load={load} rows={12}>
        {(d) => {
          if (d.tools.length === 0)
            return (
              <Sheet>
                <Empty title={`No tool calls ${RANGES[key].label.toLowerCase()}`}>Pick a longer range at the top.</Empty>
              </Sheet>
            );
          const calls = d.tools.reduce((a, t) => a + t.calls, 0);
          const errors = d.tools.reduce((a, t) => a + t.errors, 0);
          const maxShare = Math.max(...d.tools.map((t) => t.shareOfTime));
          const helpersDone = d.helpers.byStatus.done ?? 0;
          const bot = d.sites.reduce((a, s) => a + s.botChecks, 0);
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Tool calls", value: num(calls), sub: `${num(errors)} failed (${pct(errors / (calls || 1), 1)})`, to: href("/monitor/traces", { errorsIn: "tools" }) },
                  { label: "Approvals", value: num(d.approvals.count), sub: `${d.approvals.approved} approved, wait p50 ${ms(d.approvals.wait.p50)}`, to: href("/monitor/traces", { gate: "approval", sort: "ownerWaitMs" }) },
                  { label: "Gate refusals", value: num(d.gate.filter((g) => g.decision === "refused").reduce((a, g) => a + g.count, 0)), sub: "clicks the gate stopped", to: href("/monitor/traces", { gate: "refused" }) },
                  { label: "Helpers", value: num(d.helpers.count), sub: `${pct(helpersDone / (d.helpers.count || 1))} finished, p50 ${ms(d.helpers.duration.p50)}`, to: href("/monitor/traces", { tool: "run_helpers" }) },
                  { label: "Seek found", value: d.seek.count ? pct(d.seek.found / d.seek.count) : "–", sub: `${d.seek.count} seeks, moves p50 ${d.seek.moves.p50}`, to: href("/monitor/traces", { tool: "seek" }) },
                  { label: "Bot checks", value: num(bot), sub: "pages that asked if it was human" },
                ]}
              />
              <Sheet title="Tools" aside="click a row for its requests" flush>
                <DataTable<ToolRow>
                  label="Tools"
                  rows={d.tools}
                  rowKey={(t) => `${t.name}|${t.agent}`}
                  rowHref={(t) => href("/monitor/traces", { tool: t.name, sort: "wallMs" })}
                  defaultSort={{ key: "calls", order: "desc" }}
                  exportName="tools"
                  exportRow={(t) => ({ name: t.name, agent: t.agent, calls: t.calls, errors: t.errors, p50Ms: t.latency.p50, p95Ms: t.latency.p95, shareOfTime: t.shareOfTime })}
                  columns={[
                    { key: "name", label: "Tool", sort: (t) => t.name, render: (t) => <span className="mono">{t.name}</span> },
                    { key: "agent", label: "Called by", sort: (t) => t.agent, render: (t) => <span className="graphite">{t.agent === "lead" ? "lead" : "helpers"}</span> },
                    { key: "calls", label: "Calls", num: true, sort: (t) => t.calls, render: (t) => num(t.calls) },
                    { key: "errors", label: "Errors", num: true, sort: (t) => t.errors / (t.calls || 1), render: (t) => (t.errors ? <span style={{ color: "var(--brick)" }}>{`${t.errors} (${pct(t.errors / t.calls)})`}</span> : <span className="muted">0</span>) },
                    { key: "p50", label: "p50", num: true, sort: (t) => t.latency.p50, render: (t) => ms(t.latency.p50) },
                    { key: "p95", label: "p95", num: true, sort: (t) => t.latency.p95, render: (t) => ms(t.latency.p95) },
                    { key: "share", label: "Share of lead's tool time", num: true, sort: (t) => t.shareOfTime, render: (t) => (t.agent === "lead" ? <CellBar value={t.shareOfTime} max={maxShare}>{pct(t.shareOfTime, 1)}</CellBar> : <span className="muted">–</span>) },
                  ]}
                />
              </Sheet>
              <div className="grid two">
                <Sheet title="Gate decisions by rule" flush>
                  <DataTable
                    label="Gate decisions"
                    rows={d.gate}
                    rowKey={(g) => `${g.rule}|${g.decision}`}
                    rowHref={(g) => href("/monitor/traces", { gate: g.decision })}
                    defaultSort={{ key: "count", order: "desc" }}
                    exportName="gate"
                    columns={[
                      { key: "rule", label: "Rule", sort: (g) => g.rule, render: (g) => <span className="mono">{g.rule}</span> },
                      { key: "decision", label: "Decision", sort: (g) => g.decision, render: (g) => <Status value={g.decision} label={g.decision === "approval" ? "needed your approval" : g.decision} /> },
                      { key: "count", label: "Count", num: true, sort: (g) => g.count, render: (g) => num(g.count) },
                    ]}
                  />
                </Sheet>
                <div className="stack">
                  <Sheet title="Helpers by outcome" aside={`${num(d.helpers.memoryRefused)} stopped for memory`}>
                    <Distribution parts={Object.entries(d.helpers.byStatus).sort((a, b) => b[1] - a[1]).map(([s, n]) => ({ name: s, value: n, color: HELPER_COLORS[s] ?? "var(--glue)" }))} />
                    <hr className="rule" />
                    <dl className="kv">
                      <dt>Time, p50 / p95</dt>
                      <dd className="mono">{ms(d.helpers.duration.p50)} / {ms(d.helpers.duration.p95)}</dd>
                      <dt>Turns, p50 / p95</dt>
                      <dd className="mono">{d.helpers.turns.p50} / {d.helpers.turns.p95}</dd>
                    </dl>
                  </Sheet>
                  <Sheet title="Approvals">
                    <Distribution
                      parts={[
                        { name: "approved", value: d.approvals.approved, color: "var(--sage)" },
                        { name: "denied", value: d.approvals.denied, color: "var(--brick)" },
                        { name: "expired", value: d.approvals.expired, color: "var(--glue)" },
                      ]}
                    />
                    <hr className="rule" />
                    <dl className="kv">
                      <dt>Wait, p50 / p95</dt>
                      <dd className="mono">{ms(d.approvals.wait.p50)} / {ms(d.approvals.wait.p95)}</dd>
                    </dl>
                  </Sheet>
                </div>
              </div>
              <Sheet title="Sites" aside="page-open and page-read times; click a row for its requests" flush>
                <DataTable<SiteRow>
                  label="Sites"
                  rows={d.sites}
                  rowKey={(s) => s.site}
                  rowHref={(s) => href("/monitor/traces", { site: s.site })}
                  defaultSort={{ key: "opens", order: "desc" }}
                  exportName="sites"
                  exportRow={(s) => ({ site: s.site, opens: s.opens, openP50: s.open.p50, openP95: s.open.p95, reads: s.read.count, readP50: s.read.p50, readP95: s.read.p95, botChecks: s.botChecks, handoffs: s.handoffs, blocks: s.blocks })}
                  columns={[
                    { key: "site", label: "Site", sort: (s) => s.site, render: (s) => <span className="mono">{s.site}</span> },
                    { key: "opens", label: "Opens", num: true, sort: (s) => s.opens, render: (s) => num(s.opens) },
                    { key: "open", label: "Open p50 / p95", num: true, sort: (s) => s.open.p95, render: (s) => (s.opens ? `${ms(s.open.p50)} / ${ms(s.open.p95)}` : "–") },
                    { key: "reads", label: "Reads", num: true, sort: (s) => s.read.count, render: (s) => num(s.read.count) },
                    { key: "read", label: "Read p50 / p95", num: true, sort: (s) => s.read.p95, render: (s) => (s.read.count ? `${ms(s.read.p50)} / ${ms(s.read.p95)}` : "–") },
                    { key: "bot", label: "Bot checks", num: true, sort: (s) => s.botChecks, render: (s) => (s.botChecks ? <span style={{ color: "var(--saffron)" }}>{s.botChecks}</span> : <span className="muted">0</span>) },
                    { key: "handoffs", label: "Hand-offs", num: true, sort: (s) => s.handoffs, render: (s) => num(s.handoffs) },
                    { key: "blocks", label: "Gate blocks", num: true, sort: (s) => s.blocks, render: (s) => num(s.blocks) },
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
