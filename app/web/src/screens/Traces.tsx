import { useEffect, useState } from "react";
import { api } from "../api";
import type { TraceQuery, TraceSortKey, TraceSummary, TracesResponse } from "../api/types";
import { CatsStrip } from "../components/CatsStrip";
import { DataTable, type Column } from "../components/DataTable";
import { Chip, Loaded, PageHead, Seg, Sheet, Status, Tag } from "../components/ui";
import { ROLES } from "../lib/domain";
import { ms, num, pct, usd, when } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, Link, setParams, useLocation } from "../lib/router";

/** Filters that come from other screens' numbers, shown as chips. */
const SPAN_FILTERS: Array<{ key: keyof TraceQuery; label: string; show?: (v: string) => string }> = [
  { key: "tool", label: "used tool" },
  { key: "site", label: "on site" },
  { key: "model", label: "called model" },
  { key: "role", label: "role", show: (v) => ROLES[v as keyof typeof ROLES]?.label ?? v },
  { key: "gate", label: "gate decision" },
  { key: "scripts", label: "run_script", show: (v) => (v === "with" ? "used" : "not used") },
  { key: "errorsIn", label: "errors in" },
  { key: "settingsHash", label: "settings" },
];

const SORTS: TraceSortKey[] = ["startedAt", "wallMs", "answerMs", "costUsd", "turns", "llmCalls", "toolCalls", "ownerWaitMs"];

export function queryFrom(params: URLSearchParams): TraceQuery {
  const r = toRange(rangeKey(params));
  const from = Number(params.get("from")) || r.from;
  const to = Number(params.get("to")) || r.to;
  const sort = params.get("sort") as TraceSortKey | null;
  const q: TraceQuery = { from, to, sort: sort && SORTS.includes(sort) ? sort : "startedAt", order: params.get("order") === "asc" ? "asc" : "desc" };
  for (const k of ["status", "channel", "q", "codeVersion", "tool", "site", "model", "role", "gate", "errorsIn", "settingsHash"] as const) {
    const v = params.get(k);
    if (v) q[k] = v;
  }
  const g = params.get("groupBy");
  if (g === "codeVersion" || g === "settingsHash") q.groupBy = g;
  const s = params.get("scripts");
  if (s === "with" || s === "without") q.scripts = s;
  return q;
}

function flat(t: TraceSummary): Record<string, unknown> {
  return {
    traceId: t.traceId,
    startedAt: new Date(t.startedAt).toISOString(),
    channel: t.channel,
    status: t.status,
    goal: t.goal,
    wallMs: t.wallMs,
    answerMs: t.answerMs,
    firstUpdateMs: t.firstUpdateMs,
    ownerWaitMs: t.ownerWaitMs,
    costUsd: Number(t.costUsd.toFixed(5)),
    afterAnswerCostUsd: Number(t.afterAnswerCostUsd.toFixed(5)),
    turns: t.turns,
    llmCalls: t.llmCalls,
    toolCalls: t.toolCalls,
    toolErrors: t.toolErrors,
    helpers: t.helpers,
    scripts: t.scripts,
    gateBlocks: t.gateBlocks,
    approvals: t.approvals,
    handoffs: t.handoffs,
    inputTokens: t.tokens.input,
    cacheReadTokens: t.tokens.cacheRead,
    outputTokens: t.tokens.output,
    codeVersion: t.codeVersion,
    settingsHash: t.settingsHash,
    ...Object.fromEntries(Object.entries(t.layerMs).map(([k, v]) => [`${k}Ms`, v])),
  };
}

export function Traces() {
  const loc = useLocation();
  const query = queryFrom(loc.params);
  const key = JSON.stringify(query);
  const load = useLoad(() => api.traces({ ...query, limit: 50 }), [key]);
  const [more, setMore] = useState<{ items: TraceSummary[]; cursor: string | null } | null>(null);
  useEffect(() => setMore(null), [key]);
  const [search, setSearch] = useState(query.q ?? "");
  useEffect(() => setSearch(query.q ?? ""), [query.q]);

  const loadMore = async (cursor: string) => {
    const r: TracesResponse = await api.traces({ ...query, cursor, limit: 50 });
    setMore((m) => ({ items: [...(m?.items ?? []), ...r.items], cursor: r.nextCursor }));
  };

  const custom = loc.params.get("from") && loc.params.get("to");
  const columns: Array<Column<TraceSummary>> = [
    { key: "startedAt", label: "Started", sort: (t) => t.startedAt, render: (t) => <span className="mono nowrap">{when(t.startedAt)}</span> },
    { key: "goal", label: "Request", className: "goal", render: (t) => <Link to={href(`/monitor/traces/${t.traceId}`)} className={t.taskId ? "casual" : "muted"} title={t.goal}>{t.goal}</Link> },
    { key: "channel", label: "Channel", render: (t) => <span className="graphite">{t.channel ?? "–"}</span> },
    { key: "status", label: "Status", render: (t) => <Status value={t.status} /> },
    { key: "answerMs", label: "Answer", num: true, sort: (t) => t.answerMs ?? -1, render: (t) => ms(t.answerMs) },
    { key: "ownerWaitMs", label: "Waited for you", num: true, sort: (t) => t.ownerWaitMs, render: (t) => (t.ownerWaitMs ? ms(t.ownerWaitMs) : <span className="muted">–</span>) },
    { key: "layers", label: "Time by layer", render: (t) => (t.workMs > 0 ? <div style={{ width: 120 }}><CatsStrip layerMs={t.layerMs} variant="compact" legend={false} /></div> : null) },
    { key: "costUsd", label: "Cost", num: true, sort: (t) => t.costUsd, render: (t) => usd(t.costUsd) },
    { key: "turns", label: "Turns", num: true, sort: (t) => t.turns, render: (t) => num(t.turns) },
    { key: "llmCalls", label: "Model calls", num: true, sort: (t) => t.llmCalls, render: (t) => num(t.llmCalls) },
    { key: "toolCalls", label: "Tool calls", num: true, sort: (t) => t.toolCalls, render: (t) => (t.toolErrors ? <span title={`${t.toolErrors} failed`}>{num(t.toolCalls)} <span style={{ color: "var(--brick)" }}>({t.toolErrors})</span></span> : num(t.toolCalls)) },
    { key: "helpers", label: "Helpers", num: true, render: (t) => (t.helpers ? num(t.helpers) : <span className="muted">–</span>) },
    { key: "scripts", label: "Scripts", num: true, render: (t) => (t.scripts ? num(t.scripts) : <span className="muted">–</span>) },
    { key: "codeVersion", label: "Code", render: (t) => <Tag mono>{t.codeVersion}</Tag> },
  ];

  const sortClick = (k: string) => {
    const same = query.sort === k;
    setParams({ sort: k === "startedAt" && same && query.order === "asc" ? null : k, order: same && query.order === "desc" ? "asc" : null });
  };

  return (
    <>
      <PageHead
        title="Traces"
        sub="Every request from you, with what it cost and where its time went. Group by code version to see whether a change helped."
        actions={
          <Seg
            label="Group"
            value={query.groupBy ?? "none"}
            options={[
              { value: "none", label: "No grouping" },
              { value: "codeVersion", label: "By code version" },
              { value: "settingsHash", label: "By model settings" },
            ]}
            onChange={(v) => setParams({ groupBy: v === "none" ? null : v })}
          />
        }
      />
      <div className="filters">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setParams({ q: search.trim() || null });
          }}
        >
          <input className="input" type="search" placeholder="Find words in the request, or a trace id" aria-label="Search requests" value={search} onChange={(e) => setSearch(e.target.value)} onBlur={() => setParams({ q: search.trim() || null })} />
        </form>
        <select className="select" aria-label="Status" value={query.status ?? ""} onChange={(e) => setParams({ status: e.target.value || null })}>
          <option value="">Any status</option>
          {["done", "failed", "cancelled", "running", "replied", "rejected"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select className="select" aria-label="Channel" value={query.channel ?? ""} onChange={(e) => setParams({ channel: e.target.value || null })}>
          <option value="">Any channel</option>
          {["phone", "telegram", "panel", "terminal"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <input className="input mono" style={{ width: 120 }} aria-label="Code version" placeholder="code version" defaultValue={query.codeVersion ?? ""} key={query.codeVersion ?? ""} onBlur={(e) => setParams({ codeVersion: e.target.value.trim() || null })} onKeyDown={(e) => e.key === "Enter" && setParams({ codeVersion: (e.target as HTMLInputElement).value.trim() || null })} />
        {SPAN_FILTERS.map((f) => {
          const v = query[f.key];
          return typeof v === "string" ? <Chip key={f.key} label={f.label} value={f.show ? f.show(v) : v} onClear={() => setParams({ [f.key]: null })} /> : null;
        })}
        {custom ? <Chip label="between" value={`${when(query.from)} and ${when(query.to)}`} onClear={() => setParams({ from: null, to: null })} /> : null}
        <span className="muted" style={{ marginLeft: "auto" }}>{custom ? "custom window" : RANGES[rangeKey(loc.params)].label}</span>
      </div>
      <Loaded load={load} rows={12}>
        {(d) => (
          <div className="stack">
            {d.groups && query.groupBy ? (
              <Sheet title={query.groupBy === "codeVersion" ? "By code version" : "By model settings"} aside="Click a row to see its requests" flush>
                <DataTable
                  label="Groups"
                  rows={d.groups}
                  rowKey={(g) => g.key}
                  rowHref={(g) => href(loc.path, { ...Object.fromEntries(loc.params), groupBy: null, [query.groupBy!]: g.key })}
                  defaultSort={{ key: "requests", order: "desc" }}
                  exportName={`traces-by-${query.groupBy}`}
                  exportRow={(g) => ({ key: g.key, requests: g.requests, doneRate: g.doneRate, answerP50: g.answer.p50, answerP95: g.answer.p95, costPerRequest: g.costPerRequest })}
                  columns={[
                    { key: "key", label: query.groupBy === "codeVersion" ? "Code version" : "Settings", render: (g) => <Tag mono>{g.key}</Tag> },
                    { key: "requests", label: "Requests", num: true, sort: (g) => g.requests, render: (g) => num(g.requests) },
                    { key: "done", label: "Done", num: true, sort: (g) => g.doneRate, render: (g) => pct(g.doneRate) },
                    { key: "p50", label: "Answer p50", num: true, sort: (g) => g.answer.p50, render: (g) => ms(g.answer.p50) },
                    { key: "p95", label: "Answer p95", num: true, sort: (g) => g.answer.p95, render: (g) => ms(g.answer.p95) },
                    { key: "cost", label: "Cost per request", num: true, sort: (g) => g.costPerRequest, render: (g) => usd(g.costPerRequest) },
                  ]}
                />
              </Sheet>
            ) : null}
            <Sheet flush>
              <DataTable
                label="Traces"
                rows={[...d.items, ...(more?.items ?? [])]}
                rowKey={(t) => t.traceId}
                rowHref={(t) => href(`/monitor/traces/${t.traceId}`)}
                columns={columns}
                sort={{ key: query.sort ?? "startedAt", order: query.order ?? "desc" }}
                onSort={sortClick}
                exportName="traces"
                exportRow={flat}
                empty={
                  <div className="state">
                    <h3>No requests match</h3>
                    <p>Nothing in {custom ? "this window" : RANGES[rangeKey(loc.params)].label.toLowerCase()} matches these filters. Clear a filter or pick a longer range.</p>
                    <Link className="btn" to={href("/monitor/traces")}>Clear all filters</Link>
                  </div>
                }
                foot={
                  <span>
                    {num(d.items.length + (more?.items.length ?? 0))} shown
                    {(more ? more.cursor : d.nextCursor) ? (
                      <button className="btn small" style={{ marginLeft: 10 }} onClick={() => loadMore((more ? more.cursor : d.nextCursor)!)}>
                        Load 50 more
                      </button>
                    ) : null}
                  </span>
                }
              />
            </Sheet>
          </div>
        )}
      </Loaded>
    </>
  );
}
