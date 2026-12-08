import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { SpanDetailResponse, SpanRecord, TraceDetailResponse } from "../api/types";
import { CatsStrip } from "../components/CatsStrip";
import { CodeView, JsonView } from "../components/Code";
import { ErrorState, ExportMenu, Loaded, Loading, Metrics, Sheet, Status, Tabs, Tag } from "../components/ui";
import { LAYERS } from "../lib/domain";
import { ms, num, pct, shortId, tokens, usd, when } from "../lib/format";
import { useLoad } from "../lib/load";
import { href, Link, setParams, useLocation } from "../lib/router";

interface Node {
  span: SpanRecord;
  depth: number;
  children: Node[];
}

/** Spans as a tree by parent; a span whose parent is not stored (still open, or lost) is a root. */
function buildTree(spans: SpanRecord[]): Node[] {
  const byId = new Map(spans.map((s) => [s.spanId, { span: s, depth: 0, children: [] as Node[] }]));
  const roots: Node[] = [];
  for (const n of byId.values()) {
    const p = n.span.parentSpanId ? byId.get(n.span.parentSpanId) : undefined;
    if (p) p.children.push(n);
    else roots.push(n);
  }
  const sortRec = (ns: Node[], depth: number) => {
    ns.sort((a, b) => a.span.startedAt - b.span.startedAt || a.span.spanId.localeCompare(b.span.spanId));
    for (const n of ns) {
      n.depth = depth;
      sortRec(n.children, depth + 1);
    }
  };
  sortRec(roots, 0);
  return roots;
}

/** Rows open by default: the task, its turns, scripts and the helper fan-out; leaves stay folded. */
function openByDefault(s: SpanRecord): boolean {
  return s.kind === "task" || s.kind === "turn" || s.kind === "script" || (s.kind === "tool" && s.name === "run_helpers");
}

function label(s: SpanRecord): string {
  if (s.kind === "llm") return `${s.name}${s.model ? ` (${s.model.replace(/^claude-/, "").replace(/-\d.*$/, "")})` : ""}`;
  if (s.kind === "channel.in") return `in: ${s.name} → ${String(s.attrs.routing ?? "")}`;
  if (s.kind === "channel.out") return `out: ${s.name}${s.attrs.kind === "progress" ? " (update)" : ""}${Number(s.attrs.attempt) > 1 ? ` attempt ${s.attrs.attempt}` : ""}`;
  if (s.kind === "gate") return `gate: ${s.name} → ${String(s.attrs.decision)}`;
  if (s.kind === "wait") return `waiting for you: ${s.name.replace("_", " ")}`;
  if (s.kind === "engine") return `browser ${s.name}`;
  if (s.kind === "web") return `parallel ${s.name}`;
  if (s.kind === "script") return `run_script: ${String(s.attrs.purpose ?? "")}`;
  return s.name;
}

function niceStep(total: number): number {
  const steps = [1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
  return steps.find((s) => total / s <= 8) ?? 1_200_000;
}

function axisLabel(v: number): string {
  if (v === 0) return "0s";
  if (v < 60_000) return `${v / 1000}s`;
  return v % 60_000 === 0 ? `${v / 60_000}m` : `${Math.floor(v / 60_000)}m${(v % 60_000) / 1000}s`;
}

export function TracePage({ id }: { id: string }) {
  const loc = useLocation();
  const selected = loc.params.get("span");
  const load = useLoad(() => api.trace(id), [id]);
  useEffect(() => {
    if (!load.data?.live) return;
    const t = setInterval(load.reload, 5000);
    return () => clearInterval(t);
  }, [load.data?.live, load.reload]);
  return (
    <>
      <Link className="crumb" to={href("/monitor/traces")}>
        ‹ Traces
      </Link>
      <Loaded load={load} rows={14}>
        {(d) => <TraceView d={d} selected={selected} />}
      </Loaded>
    </>
  );
}

function TraceView({ d, selected }: { d: TraceDetailResponse; selected: string | null }) {
  const t = d.summary;
  const tree = useMemo(() => buildTree(d.spans), [d.spans]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // A span linked to from another screen shows: every row above it opens.
  const aboveSelected = useMemo(() => {
    const parentOf = new Map(d.spans.map((s) => [s.spanId, s.parentSpanId]));
    const out = new Set<string>();
    for (let p = selected ? parentOf.get(selected) : null; p && !out.has(p); p = parentOf.get(p)) out.add(p);
    return out;
  }, [d.spans, selected]);
  const isOpen = (s: SpanRecord) => open[s.spanId] ?? (openByDefault(s) || aboveSelected.has(s.spanId));
  const t0 = Math.min(t.startedAt, ...d.spans.map((s) => s.startedAt));
  const t1 = Math.max(t0 + 1000, ...d.spans.map((s) => s.startedAt + s.durationMs));
  const total = t1 - t0;
  const step = niceStep(total);
  const x = (at: number) => ((at - t0) / total) * 100;

  const rows: Node[] = [];
  const walk = (ns: Node[]) => {
    for (const n of ns) {
      rows.push(n);
      if (n.children.length && isOpen(n.span)) walk(n.children);
    }
  };
  walk(tree);

  const leaves = (n: Node): SpanRecord[] => (n.children.length === 0 ? [n.span] : n.children.flatMap(leaves));
  const selectedSpan = selected ? d.spans.find((s) => s.spanId === selected) ?? null : null;
  const select = (s: SpanRecord) => setParams({ span: s.spanId });

  const marks: Array<{ at: number; text: string }> = [];
  if (t.firstUpdateMs !== null && t.firstUpdateMs !== t.answerMs) marks.push({ at: t.startedAt + t.firstUpdateMs, text: "first update" });
  if (t.answerMs !== null) marks.push({ at: t.startedAt + t.answerMs, text: "answer" });

  return (
    <div className="stack">
      <div>
        <h1 className="trace-title casual">{t.goal}</h1>
        <div className="trace-meta">
          <Status value={t.status} />
          <span>{t.channel ?? "no channel"}</span>
          <span className="mono">{when(t.startedAt)}</span>
          <span>
            took <b className="mono">{ms(t.wallMs)}</b>
          </span>
          <span>
            cost <b className="mono">{usd(t.costUsd)}</b>
          </span>
          <Link to={href("/monitor/traces", { codeVersion: t.codeVersion })} title="Requests on this code version">
            <Tag mono>{t.codeVersion}</Tag>
          </Link>
          <Link to={href("/monitor/traces", { settingsHash: t.settingsHash })} title={`Model settings: ${JSON.stringify(t.settings)}`}>
            <Tag mono>settings {t.settingsHash}</Tag>
          </Link>
          <span className="mono muted" title={t.traceId}>
            trace {shortId(t.traceId)}
          </span>
          {d.live ? <Tag tone="needs">running: more spans arrive as it works</Tag> : null}
          <span style={{ marginLeft: "auto" }}>
            <ExportMenu name={`trace-${shortId(t.traceId)}`} rows={() => d.spans.map((s) => ({ ...s, tokens: s.tokens, attrs: s.attrs }))} />
          </span>
        </div>
      </div>
      <CatsStrip layerMs={t.layerMs} />
      <Metrics
        items={[
          { label: "First update", value: ms(t.firstUpdateMs), sub: t.queueMs ? `${ms(t.queueMs)} in the queue` : "no queue" },
          { label: "Answer", value: ms(t.answerMs), sub: `work ${ms(t.workMs)} across agents` },
          { label: "Waited for you", value: ms(t.ownerWaitMs), sub: `${t.approvals} approvals, ${t.handoffs} hand-offs` },
          { label: "Model calls", value: num(t.llmCalls), sub: `${tokens(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite)} in, ${tokens(t.tokens.output)} out` },
          { label: "Cache read", value: pct(t.tokens.cacheRead / (t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite || 1)), sub: "of input tokens" },
          { label: "Tool calls", value: num(t.toolCalls), sub: `${t.toolErrors} failed, ${t.gateBlocks} blocked by the gate` },
          { label: "Cost", value: usd(t.costUsd), sub: `${usd(t.afterAnswerCostUsd)} after the answer` },
        ]}
      />
      <div className="trace-layout">
        <Sheet title="Timeline" aside={`${num(d.spans.length)} spans, ${t.turns} turns, ${t.helpers} helpers, ${t.scripts} scripts`} flush>
          <div className="timeline" role="tree" aria-label="Span timeline">
            <div className="tl-head">
              <div>Span</div>
              <div className="tl-axis">
                {Array.from({ length: Math.floor(total / step) + 1 }, (_, k) => (
                  <span key={k} style={{ left: `${x(t0 + k * step)}%` }}>
                    {axisLabel(k * step)}
                  </span>
                ))}
                {marks.map((m) => (
                  <span key={m.text} className="tl-mark-label" style={{ left: `${x(m.at)}%`, top: 19 }}>
                    {m.text}
                  </span>
                ))}
              </div>
              <div style={{ textAlign: "right" }}>Time</div>
            </div>
            {rows.map((n) => {
              const s = n.span;
              const kids = n.children.length > 0;
              const folded = kids && !isOpen(s);
              const container = kids && !folded;
              return (
                <div
                  key={s.spanId}
                  className={`tl-row ${s.kind === "turn" ? "group-start" : ""}`}
                  role="treeitem"
                  aria-level={n.depth + 1}
                  aria-expanded={kids ? !folded : undefined}
                  aria-selected={selected === s.spanId}
                  tabIndex={0}
                  onClick={() => select(s)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") select(s);
                    if (e.key === "ArrowRight" && kids) setOpen((o) => ({ ...o, [s.spanId]: true }));
                    if (e.key === "ArrowLeft" && kids) setOpen((o) => ({ ...o, [s.spanId]: false }));
                  }}
                  data-kind={s.kind}
                >
                  <div className="tl-label" style={{ paddingLeft: 10 + n.depth * 14 }}>
                    {kids ? (
                      <button
                        className="twisty"
                        aria-label={folded ? "Unfold" : "Fold"}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen((o) => ({ ...o, [s.spanId]: folded }));
                        }}
                      >
                        {folded ? "▸" : "▾"}
                      </button>
                    ) : (
                      <span className="twisty" />
                    )}
                    <i style={{ width: 8, height: 8, borderRadius: 2, flex: "none", background: LAYERS[s.layer].color }} />
                    <span className={s.kind === "turn" || s.kind === "task" ? "name" : "name mono"} style={{ fontWeight: s.kind === "turn" ? 600 : undefined }}>
                      {label(s)}
                    </span>
                    {s.agent !== "lead" && s.agent !== "system" ? <span className="agent">{s.agent}</span> : null}
                    {s.status !== "ok" ? <Status value={s.status} label="" /> : null}
                  </div>
                  <div className="tl-track">
                    {Array.from({ length: Math.floor(total / step) + 1 }, (_, k) => (
                      <span key={k} className="gridl" style={{ left: `${x(t0 + k * step)}%` }} />
                    ))}
                    {marks.map((m) => (
                      <span key={m.text} className="gridl" style={{ left: `${x(m.at)}%`, background: "var(--graphite)", opacity: 0.5 }} />
                    ))}
                    <span
                      className={`tl-bar ${container ? "container" : ""} ${s.kind === "wait" ? "wait" : ""}`}
                      data-status={s.status}
                      style={{ left: `${x(s.startedAt)}%`, width: `${(s.durationMs / total) * 100}%`, ["--c" as string]: LAYERS[s.layer].color }}
                    />
                    {folded
                      ? leaves(n)
                          .filter((l) => l !== s)
                          .map((l) => (
                            <span key={l.spanId} className={`tl-bar ${l.kind === "wait" ? "wait" : ""}`} data-status={l.status} style={{ left: `${x(l.startedAt)}%`, width: `${(l.durationMs / total) * 100}%`, ["--c" as string]: LAYERS[l.layer].color }} />
                          ))
                      : null}
                    {s.durationMs / total > 0.08 && !container ? null : (
                      <span className="tl-bar-label" style={x(s.startedAt + s.durationMs) > 86 ? { right: `calc(${100 - x(s.startedAt)}% + 4px)` } : { left: `calc(${x(s.startedAt + s.durationMs)}% + 4px)` }}>
                        {s.kind === "turn" || s.kind === "task" ? "" : ms(s.durationMs)}
                      </span>
                    )}
                  </div>
                  <div className="tl-dur">{ms(s.durationMs)}</div>
                </div>
              );
            })}
          </div>
        </Sheet>
        <SpanPanel span={selectedSpan} spans={d.spans} t0={t.startedAt} />
      </div>
    </div>
  );
}

type TabId = "summary" | "prompt" | "reply" | "input" | "result" | "code" | "screenshot" | "gate";

function SpanPanel({ span, spans, t0 }: { span: SpanRecord | null; spans: SpanRecord[]; t0: number }) {
  if (!span)
    return (
      <Sheet title="Selected span" className="side-panel">
        <div className="state" style={{ padding: "24px 8px" }}>
          <h3>Pick a row in the timeline</h3>
          <p>Its prompt and reply, tool input and result, screenshot and gate decision show here.</p>
        </div>
      </Sheet>
    );
  return <SpanDetail key={span.spanId} span={span} spans={spans} t0={t0} />;
}

function SpanDetail({ span, spans, t0 }: { span: SpanRecord; spans: SpanRecord[]; t0: number }) {
  const load = useLoad(() => api.span(span.spanId), [span.spanId]);
  const gate = span.kind === "gate" ? span : spans.find((s) => s.parentSpanId === span.spanId && s.kind === "gate") ?? null;
  const isLlm = span.kind === "llm";
  const d = load.data;
  const io = d?.payload ?? d?.referenced ?? null;
  const tabs: Array<{ id: TabId; label: string; disabled?: boolean }> = [
    { id: "summary", label: "Summary" },
    ...(isLlm
      ? [
          { id: "prompt" as const, label: "Prompt", disabled: !io },
          { id: "reply" as const, label: "Reply", disabled: !io },
        ]
      : [
          { id: "input" as const, label: "Input", disabled: !io },
          { id: "result" as const, label: "Result", disabled: !io },
        ]),
    ...(span.kind === "script" ? [{ id: "code" as const, label: "Code" }] : []),
    ...(d?.screenshotUrl ? [{ id: "screenshot" as const, label: "Screenshot" }] : []),
    ...(gate ? [{ id: "gate" as const, label: "Gate" }] : []),
  ];
  const [tab, setTab] = useState<TabId>(isLlm ? "prompt" : span.kind === "script" ? "code" : span.kind === "tool" || span.kind === "channel.in" || span.kind === "channel.out" || span.kind === "helper" ? "result" : "summary");
  const active = tabs.some((t) => t.id === tab && !t.disabled) ? tab : "summary";

  return (
    <section className="sheet side-panel" aria-label="Selected span">
      <div className="sheet-head">
        <h2 className="mono">{label(span)}</h2>
        <div className="aside">
          <Status value={span.status} />
        </div>
      </div>
      <Tabs value={active} tabs={tabs} onChange={setTab} />
      <div className="sheet-body">
        {load.error ? <ErrorState message={load.error} retry={load.reload} /> : !d ? <Loading rows={8} /> : <TabBody tab={active} span={span} d={d} gate={gate} t0={t0} />}
      </div>
    </section>
  );
}

function TabBody({ tab, span, d, gate, t0 }: { tab: TabId; span: SpanRecord; d: SpanDetailResponse; gate: SpanRecord | null; t0: number }) {
  const io = d.payload ?? d.referenced;
  const size = (n: number | undefined) => (n ? `${(n / 1024).toFixed(1)} KB` : null);
  switch (tab) {
    case "prompt":
      return <Prompt value={io?.input} bytes={size(d.payload?.inputBytes)} />;
    case "reply":
      return <JsonView value={io?.output} label="Reply" />;
    case "input":
      return (
        <>
          {!d.payload && d.referenced ? <Ref span={span} /> : null}
          <JsonView value={io?.input} label="Input" />
        </>
      );
    case "result":
      return (
        <>
          {!d.payload && d.referenced ? <Ref span={span} /> : null}
          <JsonView value={io?.output} label="Result" />
        </>
      );
    case "code":
      return (
        <>
          <CodeView code={String(span.attrs.code ?? "")} />
          <p>
            <Link to={href(`/monitor/scripts/${span.spanId}`)}>Open this script with its calls</Link>
          </p>
        </>
      );
    case "screenshot":
      return <img className="shot" src={d.screenshotUrl!} alt={`Screenshot of ${span.site ?? "the page"}`} />;
    case "gate":
      return gate ? (
        <dl className="kv">
          <dt>Decision</dt>
          <dd>
            <Status value={String(gate.attrs.decision)} />
          </dd>
          <dt>Rule</dt>
          <dd className="mono">{String(gate.attrs.rule)}</dd>
          <dt>Level</dt>
          <dd>{gate.attrs.level ? String(gate.attrs.level) : "none needed"}</dd>
          <dt>Probe time</dt>
          <dd className="mono">{ms(Number(gate.attrs.probeMs ?? 0))}</dd>
          <dt>Site</dt>
          <dd className="mono">{gate.site ?? "–"}</dd>
        </dl>
      ) : null;
    default:
      return <Summary span={span} t0={t0} />;
  }
}

function Ref({ span }: { span: SpanRecord }) {
  return span.ref ? (
    <p className="muted" style={{ marginTop: 0 }}>
      Read from <span className="mono">{span.ref.table}</span> row <span className="mono">{span.ref.id}</span>; telemetry keeps a reference, not a copy.
    </p>
  ) : null;
}

/**
 * A model call's input as the capture stores it: a conversation `{ system: blocks, tools: tool
 * definitions, messages }`, or a JSON call `{ system: string, prompt }`.
 */
interface CapturedPrompt {
  system?: string | Array<{ text?: string }>;
  tools?: Array<{ name?: string }>;
  messages?: Array<{ role: string; content: string | Array<{ type?: string; text?: string }> }>;
  prompt?: string;
}

function Prompt({ value, bytes }: { value: unknown; bytes: string | null }) {
  const v = value as CapturedPrompt | null;
  const messages = v && (Array.isArray(v.messages) ? v.messages : typeof v.prompt === "string" ? [{ role: "user", content: v.prompt }] : null);
  if (!v || !messages) return <JsonView value={value} label="Prompt" />;
  const system = typeof v.system === "string" ? v.system : (v.system ?? []).map((b) => b.text ?? "").join("\n\n");
  const tools = (v.tools ?? []).map((t) => t.name).filter(Boolean);
  return (
    <div aria-label="Prompt">
      <dl className="kv" style={{ marginBottom: 10 }}>
        <dt>System</dt>
        <dd>
          {system ? (
            <details>
              <summary className="mono">{num(system.length)} characters</summary>
              <pre className="json">{system}</pre>
            </details>
          ) : (
            <span className="muted">none</span>
          )}
        </dd>
        <dt>Tools</dt>
        <dd className="mono">{tools.length ? tools.join(", ") : "none"}</dd>
        {bytes ? (
          <>
            <dt>Size</dt>
            <dd className="mono">{bytes}</dd>
          </>
        ) : null}
      </dl>
      {messages.map((m, i) => (
        <div className="msg" key={i}>
          <div className="role">{m.role}</div>
          {(typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content).map((block, j) =>
            block.type === "text" && typeof block.text === "string" ? (
              <div key={j} style={{ whiteSpace: "pre-wrap" }}>
                {block.text}
              </div>
            ) : (
              <JsonView key={j} value={block} />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

function Summary({ span, t0 }: { span: SpanRecord; t0: number }) {
  const rows: Array<[string, ReactNode]> = [
    ["Kind", <span className="mono">{span.kind}</span>],
    ["Layer", LAYERS[span.layer].label],
    ["Agent", span.agent],
    ["Status", <Status value={span.status} />],
    ...(span.error ? ([["Error", <span style={{ color: "var(--brick)" }}>{span.error}</span>]] as Array<[string, ReactNode]>) : []),
    ["Started", <span className="mono">+{ms(span.startedAt - t0)}</span>],
    ["Duration", <span className="mono">{ms(span.durationMs)}</span>],
    ["Own time", <span className="mono">{ms(span.selfMs)}</span>],
    ...(span.model ? ([["Model", <span className="mono">{span.model}</span>]] as Array<[string, ReactNode]>) : []),
    ...(span.tokens
      ? ([["Tokens", <span className="mono">{`${tokens(span.tokens.input)} fresh, ${tokens(span.tokens.cacheRead)} cache read, ${tokens(span.tokens.cacheWrite)} cache write, ${tokens(span.tokens.output)} out`}</span>]] as Array<[string, ReactNode]>)
      : []),
    ...(span.costUsd !== null ? ([["Cost", <span className="mono">{usd(span.costUsd)}{span.phase === "after_answer" ? " (after the answer)" : ""}</span>]] as Array<[string, ReactNode]>) : []),
    ...(span.site ? ([["Site", <Link to={href("/monitor/traces", { site: span.site })} className="mono">{span.site}</Link>]] as Array<[string, ReactNode]>) : []),
    ...(span.ref ? ([["Stored in", <span className="mono">{`${span.ref.table} ${span.ref.id}`}</span>]] as Array<[string, ReactNode]>) : []),
  ];
  const attrs = Object.fromEntries(Object.entries(span.attrs).filter(([k, v]) => v !== undefined && k !== "code"));
  return (
    <>
      <dl className="kv">
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(attrs).length ? (
        <>
          <hr className="rule" />
          <JsonView value={attrs} label="Attributes" />
        </>
      ) : null}
    </>
  );
}
