/** The read API's answers, computed from the mock world's spans the way the server sums its tables. */
import type {
  Bucket,
  ProviderId,
  Channel,
  ChannelsResponse,
  LayerCard,
  Latency,
  ModelRow,
  ModelsResponse,
  OverviewResponse,
  Range,
  ScriptDetailResponse,
  ScriptQuery,
  ScriptsResponse,
  SpanRecord,
  StoreResponse,
  SystemResponse,
  ToolsResponse,
  TraceQuery,
  TraceSummary,
  TracesResponse,
} from "../types";
import { CATS_ORDER, roleOf } from "../../lib/domain";
import type { World } from "./world";
import { MODELS } from "./world";
import { rng } from "./rng";

const ANTHROPIC = "anthropic" as ProviderId;

export function latency(values: number[]): Latency {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const v = [...values].sort((a, b) => a - b);
  const q = (p: number) => v[Math.min(v.length - 1, Math.floor(p * v.length))]!;
  return { count: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1]! };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function inRange(w: World, range: Range): TraceSummary[] {
  return w.traces.filter((t) => t.startedAt >= range.from && t.startedAt <= range.to);
}

function spansOf(w: World, traces: TraceSummary[]): SpanRecord[] {
  return traces.flatMap((t) => w.spansByTrace.get(t.traceId) ?? []);
}

const tasks = (ts: TraceSummary[]) => ts.filter((t) => t.taskId !== null);
const finished = (ts: TraceSummary[]) => tasks(ts).filter((t) => t.status !== "running");

function bucketSize(range: Range): number {
  const span = range.to - range.from;
  if (span <= 2 * 3_600_000) return 5 * 60_000;
  if (span <= 2 * 86_400_000) return 3_600_000;
  return 86_400_000;
}

function buckets(range: Range, items: Array<{ t: number; v: number }>, reduce: (vs: number[]) => number): Bucket[] {
  const size = bucketSize(range);
  const start = Math.floor(range.from / size) * size;
  const out: Bucket[] = [];
  for (let t = start; t <= range.to; t += size) {
    const vs = items.filter((i) => i.t >= t && i.t < t + size).map((i) => i.v);
    out.push({ t, value: vs.length ? reduce(vs) : 0 });
  }
  return out;
}

/** The spans that count as one layer's calls. Store operations are counters on turns, not spans. */
function layerCalls(layer: string, spans: SpanRecord[], traces: TraceSummary[]): SpanRecord[] | number {
  switch (layer) {
    case "channel":
      return spans.filter((s) => s.kind === "channel.in" || s.kind === "channel.out");
    case "ai":
      return spans.filter((s) => s.kind === "llm");
    case "tools":
      return spans.filter((s) => s.kind === "tool" || s.kind === "script");
    default:
      return sum(spans.filter((s) => s.kind === "turn").map((s) => Number(s.attrs.storeCalls ?? 0))) + traces.length * 9;
  }
}

export function overview(w: World, range: Range): OverviewResponse {
  const ts = inRange(w, range);
  const done = finished(ts);
  const spans = spansOf(w, ts);
  const work = sum(ts.map((t) => t.workMs)) || 1;
  const layerMs = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
  for (const t of ts) for (const k of Object.keys(layerMs) as Array<keyof typeof layerMs>) layerMs[k] += t.layerMs[k];
  const tok = ts.reduce((a, t) => ({ input: a.input + t.tokens.input, read: a.read + t.tokens.cacheRead, write: a.write + t.tokens.cacheWrite }), { input: 0, read: 0, write: 0 });
  const cost = sum(ts.map((t) => t.costUsd));
  const layers: LayerCard[] = CATS_ORDER.map((layer) => {
    const calls = layerCalls(layer, spans, ts);
    const list = typeof calls === "number" ? [] : calls;
    return {
      layer,
      calls: typeof calls === "number" ? calls : calls.length,
      shareOfTime: layerMs[layer] / work,
      errors: list.filter((s) => s.status === "error").length,
      latency: layer === "store" ? { count: 0, p50: 3, p95: 11, max: 140 } : latency(list.map((s) => s.durationMs)),
      costUsd: layer === "ai" ? cost : 0,
    };
  });
  const llm = spans.filter((s) => s.kind === "llm");
  const roles = [...new Set(llm.map((s) => roleOf(s.name)))];
  const toolSpans = spans.filter((s) => s.kind === "tool" && s.agent === "lead" && !s.attrs.primitive);
  const byTool = groupBy(toolSpans, (s) => s.name);
  const siteRows = sites(spans);
  return {
    range,
    requests: tasks(ts).length,
    doneRate: done.length ? done.filter((t) => t.status === "done").length / done.length : 0,
    answer: latency(done.flatMap((t) => (t.answerMs === null ? [] : [t.answerMs]))),
    firstUpdate: latency(done.flatMap((t) => (t.firstUpdateMs === null ? [] : [t.firstUpdateMs]))),
    costUsd: cost,
    costPerRequest: tasks(ts).length ? cost / tasks(ts).length : 0,
    afterAnswerCostUsd: sum(ts.map((t) => t.afterAnswerCostUsd)),
    cacheHitRate: tok.read / (tok.input + tok.read + tok.write || 1),
    layers,
    layerMs,
    ownerWaitMs: sum(ts.map((t) => t.ownerWaitMs)),
    series: {
      answerP50: buckets(range, done.flatMap((t) => (t.answerMs === null ? [] : [{ t: t.startedAt, v: t.answerMs }])), (vs) => latency(vs).p50),
      answerP95: buckets(range, done.flatMap((t) => (t.answerMs === null ? [] : [{ t: t.startedAt, v: t.answerMs }])), (vs) => latency(vs).p95),
      costByRole: roles.map((role) => ({ role, buckets: buckets(range, llm.filter((s) => roleOf(s.name) === role).map((s) => ({ t: s.startedAt, v: s.costUsd ?? 0 })), sum) })),
      requests: buckets(range, tasks(ts).map((t) => ({ t: t.startedAt, v: 1 })), (vs) => vs.length),
    },
    slowestTools: [...byTool].map(([name, list]) => ({ name, p95: latency(list.map((s) => s.durationMs)).p95, calls: list.length })).sort((a, b) => b.p95 - a.p95).slice(0, 6),
    costliestRoles: roles.map((role) => {
      const l = llm.filter((s) => roleOf(s.name) === role);
      return { role, costUsd: sum(l.map((s) => s.costUsd ?? 0)), calls: l.length };
    }).sort((a, b) => b.costUsd - a.costUsd),
    blockingSites: siteRows.filter((s) => s.botChecks + s.handoffs + s.blocks > 0).map((s) => ({ site: s.site, blocks: s.botChecks + s.blocks, handoffs: s.handoffs })).sort((a, b) => b.blocks + b.handoffs - a.blocks - a.handoffs).slice(0, 6),
    live: { activeTraceId: w.liveTraceId && w.traces.find((t) => t.traceId === w.liveTraceId && t.startedAt >= range.from) ? w.liveTraceId : null, queued: 1 },
  };
}

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const i of items) {
    const k = key(i);
    const l = m.get(k);
    if (l) l.push(i);
    else m.set(k, [i]);
  }
  return m;
}

/** Does this trace match every span-level filter of the query? */
function matchesSpans(w: World, t: TraceSummary, q: TraceQuery): boolean {
  if (!q.tool && !q.site && !q.model && !q.role && !q.gate && !q.errorsIn) return true;
  const spans = w.spansByTrace.get(t.traceId) ?? [];
  if (q.tool && !spans.some((s) => (s.kind === "tool" || s.kind === "script") && (s.name === q.tool || (q.tool === "run_script" && s.kind === "script")))) return false;
  if (q.site && !spans.some((s) => s.site === q.site)) return false;
  if (q.model && !spans.some((s) => s.model === q.model)) return false;
  if (q.role && !spans.some((s) => s.kind === "llm" && roleOf(s.name) === q.role)) return false;
  if (q.gate && !spans.some((s) => s.kind === "gate" && s.attrs.decision === q.gate)) return false;
  if (q.errorsIn && !spans.some((s) => s.layer === q.errorsIn && s.status === "error")) return false;
  return true;
}

export function traces(w: World, q: TraceQuery): TracesResponse {
  const needle = q.q?.toLowerCase().trim();
  let list = inRange(w, q).filter(
    (t) =>
      (!q.status || t.status === q.status) &&
      (!q.channel || t.channel === q.channel) &&
      (!q.codeVersion || t.codeVersion === q.codeVersion) &&
      (!q.settingsHash || t.settingsHash === q.settingsHash) &&
      (!q.scripts || (q.scripts === "with" ? t.scripts > 0 : t.scripts === 0 && t.taskId !== null)) &&
      (!needle || t.goal.toLowerCase().includes(needle) || t.traceId.startsWith(needle)) &&
      matchesSpans(w, t, q),
  );
  const key = q.sort ?? "startedAt";
  const dir = q.order === "asc" ? 1 : -1;
  list = [...list].sort((a, b) => ((a[key] ?? -1) - (b[key] ?? -1)) * dir);
  const groups = q.groupBy
    ? [...groupBy(list, (t) => t[q.groupBy!])].map(([key, ts]) => {
        const done = ts.filter((t) => t.taskId && t.status !== "running");
        return {
          key,
          requests: ts.filter((t) => t.taskId).length,
          answer: latency(done.flatMap((t) => (t.answerMs === null ? [] : [t.answerMs]))),
          costPerRequest: sum(ts.map((t) => t.costUsd)) / (ts.filter((t) => t.taskId).length || 1),
          doneRate: done.length ? done.filter((t) => t.status === "done").length / done.length : 0,
        };
      })
    : undefined;
  const offset = Number(q.cursor ?? 0);
  const limit = q.limit ?? 50;
  const items = list.slice(offset, offset + limit);
  return { items, nextCursor: offset + limit < list.length ? String(offset + limit) : null, groups };
}

export function models(w: World, range: Range): ModelsResponse {
  const spans = spansOf(w, inRange(w, range)).filter((s) => s.kind === "llm");
  const rows: ModelRow[] = [...groupBy(spans, (s) => `${roleOf(s.name)}|${s.model}`)].map(([key, list]) => {
    const [role, model] = key.split("|") as [string, string];
    const tokens = list.reduce((a, s) => ({ input: a.input + (s.tokens?.input ?? 0), output: a.output + (s.tokens?.output ?? 0), cacheRead: a.cacheRead + (s.tokens?.cacheRead ?? 0), cacheWrite: a.cacheWrite + (s.tokens?.cacheWrite ?? 0) }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const stopReasons: Record<string, number> = {};
    for (const s of list) {
      const r = String(s.attrs.stopReason ?? "unknown");
      stopReasons[r] = (stopReasons[r] ?? 0) + 1;
    }
    return {
      role,
      providerId: "anthropic",
      model,
      calls: list.length,
      errors: list.filter((s) => s.status === "error").length,
      tokens,
      costUsd: sum(list.map((s) => s.costUsd ?? 0)),
      latency: latency(list.map((s) => s.durationMs)),
      stopReasons,
      cacheHitRate: tokens.cacheRead / (tokens.input + tokens.cacheRead + tokens.cacheWrite || 1),
    };
  });
  const totalIn = (s: SpanRecord) => (s.tokens ? s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite : 0);
  const loops = spans.filter((s) => s.name === "loop");
  const byTurn = groupBy(loops, (s) => Number(s.attrs.turn ?? 1));
  return {
    rows: rows.sort((a, b) => b.costUsd - a.costUsd),
    inputByTurn: [...byTurn].sort((a, b) => a[0] - b[0]).map(([turn, l]) => {
      const lat = latency(l.map(totalIn));
      return { turn, p50: lat.p50, p95: lat.p95 };
    }),
    largest: [...spans].sort((a, b) => totalIn(b) - totalIn(a)).slice(0, 8),
    slowest: [...spans].sort((a, b) => b.durationMs - a.durationMs).slice(0, 8),
  };
}

function sites(spans: SpanRecord[]): ToolsResponse["sites"] {
  const bySite = groupBy(spans.filter((s) => s.site), (s) => s.site!);
  return [...bySite].map(([site, l]) => {
    const opens = l.filter((s) => s.kind === "engine" && s.name === "open");
    const reads = l.filter((s) => (s.kind === "engine" && s.name === "snapshot") || (s.kind === "web" && s.name === "extract"));
    return {
      site,
      opens: opens.length,
      open: latency(opens.map((s) => s.durationMs)),
      read: latency(reads.map((s) => s.durationMs)),
      botChecks: l.filter((s) => s.kind === "tool" && s.attrs.botCheck).length,
      handoffs: l.filter((s) => s.kind === "wait" && s.name === "hand_off").length,
      blocks: l.filter((s) => s.kind === "gate" && s.attrs.decision === "refused").length,
    };
  }).sort((a, b) => b.opens + b.read.count - a.opens - a.read.count);
}

export function tools(w: World, range: Range): ToolsResponse {
  const spans = spansOf(w, inRange(w, range));
  const toolSpans = spans.filter((s) => (s.kind === "tool" || s.kind === "script") && !s.attrs.primitive);
  const total = sum(toolSpans.filter((s) => s.agent === "lead").map((s) => s.durationMs)) || 1;
  const gates = spans.filter((s) => s.kind === "gate");
  const approvals = spans.filter((s) => s.kind === "wait" && s.name === "approval");
  const helpers = spans.filter((s) => s.kind === "helper");
  const byStatus: Record<string, number> = {};
  for (const h of helpers) {
    const st = h.attrs.reason === "memory" ? "memory" : String(h.attrs.status);
    byStatus[st] = (byStatus[st] ?? 0) + 1;
  }
  const seeks = spans.filter((s) => s.kind === "tool" && s.name === "seek");
  return {
    tools: [...groupBy(toolSpans, (s) => `${s.name}|${s.agent === "lead" ? "lead" : "helper"}`)].map(([k, l]) => {
      const [name, agent] = k.split("|") as [string, "lead" | "helper"];
      return { name, agent, calls: l.length, errors: l.filter((s) => s.status === "error").length, latency: latency(l.map((s) => s.durationMs)), shareOfTime: agent === "lead" ? sum(l.map((s) => s.durationMs)) / total : 0 };
    }).sort((a, b) => b.calls - a.calls),
    gate: [...groupBy(gates, (s) => `${s.attrs.rule}|${s.attrs.decision}`)].map(([k, l]) => {
      const [rule, decision] = k.split("|") as [string, "allowed" | "approval" | "refused"];
      return { rule, decision, count: l.length };
    }).sort((a, b) => b.count - a.count),
    approvals: {
      count: approvals.length,
      approved: approvals.filter((s) => s.attrs.outcome === "approved").length,
      denied: approvals.filter((s) => s.attrs.outcome === "denied").length,
      expired: approvals.filter((s) => s.attrs.outcome === "expired").length,
      wait: latency(approvals.map((s) => s.durationMs)),
    },
    helpers: { count: helpers.length, byStatus, duration: latency(helpers.map((s) => s.durationMs)), turns: latency(helpers.map((s) => Number(s.attrs.turns ?? 0))), memoryRefused: helpers.filter((h) => h.attrs.reason === "memory").length },
    seek: { count: seeks.length, found: seeks.filter((s) => s.attrs.found).length, notFound: seeks.filter((s) => !s.attrs.found).length, moves: latency(seeks.map((s) => Number(s.attrs.moves ?? 0))) },
    sites: sites(spans),
  };
}

export function scripts(w: World, q: ScriptQuery): ScriptsResponse {
  const ts = inRange(w, q);
  const all = w.scripts.filter((s) => s.row.startedAt >= q.from && s.row.startedAt <= q.to);
  const outcomes: Record<string, number> = {};
  for (const s of all) outcomes[s.row.outcome] = (outcomes[s.row.outcome] ?? 0) + 1;
  const list = all.filter((s) => !q.outcome || s.row.outcome === q.outcome).sort((a, b) => b.row.startedAt - a.row.startedAt);
  const offset = Number(q.cursor ?? 0);
  const limit = q.limit ?? 50;
  const fin = finished(ts).filter((t) => t.status === "done");
  return {
    items: list.slice(offset, offset + limit).map((s) => s.row),
    nextCursor: offset + limit < list.length ? String(offset + limit) : null,
    outcomes,
    turnsWithScript: latency(fin.filter((t) => t.scripts > 0).map((t) => t.turns)),
    turnsWithoutScript: latency(fin.filter((t) => t.scripts === 0).map((t) => t.turns)),
  };
}

export function script(w: World, spanId: string): ScriptDetailResponse | null {
  const s = w.scripts.find((x) => x.row.spanId === spanId);
  if (!s) return null;
  const calls = (w.spansByTrace.get(s.row.traceId) ?? []).filter((x) => x.parentSpanId === spanId).sort((a, b) => a.startedAt - b.startedAt);
  const span = w.spanById.get(spanId)!;
  const limits = span.attrs.limits as ScriptDetailResponse["limits"];
  return { script: s.row, calls, returned: s.template.returned, limits };
}

export function channels(w: World, range: Range): ChannelsResponse {
  const ts = inRange(w, range);
  const spans = spansOf(w, ts);
  const ins = spans.filter((s) => s.kind === "channel.in");
  const outs = spans.filter((s) => s.kind === "channel.out");
  const all: Channel[] = ["phone", "telegram", "panel", "terminal"];
  const calls = spans.filter((s) => s.kind === "call");
  const paths = groupBy(
    tasks(ts).map((t) => {
      const sp = w.spansByTrace.get(t.traceId) ?? [];
      const routing = String(sp.find((s) => s.kind === "channel.in")?.attrs.routing ?? "started_task");
      const to = [...new Set(sp.filter((s) => s.kind === "channel.out" && s.attrs.kind !== "progress").map((s) => s.name as Channel))];
      return { from: t.channel!, routing, to };
    }),
    (p) => `${p.from}|${p.routing}|${p.to.join(",")}`,
  );
  const edges = spans.filter((s) => s.kind === "channel.edge");
  return {
    channels: all.map((channel) => {
      const i = ins.filter((s) => s.name === channel);
      const o = outs.filter((s) => s.name === channel);
      const t = finished(ts).filter((x) => x.channel === channel);
      const routing: Record<string, number> = {};
      for (const s of i) routing[String(s.attrs.routing)] = (routing[String(s.attrs.routing)] ?? 0) + 1;
      return {
        channel,
        inbound: i.length,
        routing,
        queue: latency(t.map((x) => x.queueMs)),
        firstUpdate: latency(t.flatMap((x) => (x.firstUpdateMs === null ? [] : [x.firstUpdateMs]))),
        answer: latency(t.flatMap((x) => (x.answerMs === null ? [] : [x.answerMs]))),
        outbound: o.length,
        failed: o.filter((s) => s.status === "error").length,
        retries: o.filter((s) => Number(s.attrs.attempt) > 1).length,
        delivery: latency(o.map((s) => s.durationMs)),
      };
    }),
    phone: {
      calls: calls.length,
      answeredLive: calls.filter((s) => s.attrs.answer === "live").length,
      callbacks: calls.filter((s) => s.attrs.answer === "callback").length,
      voicemail: calls.filter((s) => s.attrs.answer === "voicemail").length,
      toolRoundTrip: latency(edges.map((s) => s.durationMs)),
    },
    paths: [...paths].map(([, l]) => ({ ...l[0]!, count: l.length })).sort((a, b) => b.count - a.count),
  };
}

export function store(w: World, range: Range): StoreResponse {
  const r = rng(7);
  const n = inRange(w, range).length || 1;
  const methods = [
    ["tasks.update", 14, 3.1],
    ["llmCalls.insert", 11, 2.4],
    ["toolCalls.insert", 22, 2.9],
    ["toolCalls.listForTask", 9, 6.8],
    ["messages.insert", 1, 2.2],
    ["outbox.claim", 3, 4.1],
    ["checkpoints.save", 8, 5.6],
    ["memory.searchEpisodes", 1, 18.5],
    ["memory.insertEpisode", 1, 7.2],
    ["approvals.poll", 30, 1.1],
    ["settings.get", 6, 0.9],
  ] as const;
  const spanCount = sum([...w.spansByTrace.values()].map((l) => l.length));
  return {
    methods: methods.map(([method, per, p50]) => {
      const calls = Math.round(per * n * r.range(0.8, 1.2));
      return { method, calls, latency: { count: calls, p50, p95: p50 * r.range(2.4, 4), max: p50 * r.range(9, 30) }, totalMs: Math.round(calls * p50 * 1.3) };
    }).sort((a, b) => b.totalMs - a.totalMs),
    tables: [
      ["tasks", 1840, 2.1e6],
      ["llm_calls", 21_400, 182e6],
      ["tool_calls", 38_900, 96e6],
      ["messages", 2_310, 1.2e6],
      ["outbox", 2_960, 1.9e6],
      ["episodes", 1_210, 14e6],
      ["trace_spans", spanCount * 6, spanCount * 6 * 820],
      ["trace_payloads", spanCount, spanCount * 2_400],
      ["trace_summaries", w.traces.length * 6, w.traces.length * 6 * 1_900],
    ].map(([table, rows, bytes]) => ({ table: table as string, rows: rows as number, bytes: bytes as number })),
    memory: { episodes: 1_210, skills: 14, facts: 37, retrievals: Math.round(n * 1.4), packedTokens: { count: n, p50: 1_180, p95: 2_950, max: 4_000 }, cacheHitRate: 0.62 },
    telemetry: { spans: spanCount * 6, payloads: spanCount, bytes: spanCount * 6 * 820 + spanCount * 2_400, oldest: w.now - 7 * 86_400_000, lastCleanup: w.now - 41 * 60_000 },
  };
}

export function system(w: World): SystemResponse {
  const r = rng(11);
  const freeMb: Bucket[] = [];
  for (let t = w.now - 6 * 3_600_000; t <= w.now; t += 5 * 60_000) {
    const busy = w.traces.some((x) => x.startedAt <= t && (x.endedAt ?? w.now) >= t && x.helpers > 0);
    // Helpers each hold a Chromium tab: free memory drops while they run, sometimes under the floor.
    const dip = busy || r.chance(0.1);
    freeMb.push({ t, value: Math.round((dip ? 1_380 : 3_100) + r.range(-260, 260)) });
  }
  return {
    codeVersion: "6b91e1d",
    startedAt: w.now - 38 * 3_600_000,
    restarts: 2,
    roles: [
      { role: "orchestrator", providerId: ANTHROPIC, model: MODELS.opus, effort: "high", maxTokens: null },
      { role: "helper", providerId: ANTHROPIC, model: MODELS.haiku, effort: null, maxTokens: null },
      { role: "seek", providerId: ANTHROPIC, model: MODELS.haiku, effort: null, maxTokens: null },
      { role: "compose", providerId: ANTHROPIC, model: MODELS.haiku, effort: null, maxTokens: null },
      { role: "checker", providerId: ANTHROPIC, model: MODELS.haiku, effort: null, maxTokens: null },
      { role: "memory", providerId: ANTHROPIC, model: MODELS.haiku, effort: null, maxTokens: null },
    ],
    memory: { freeMb, floorMb: 1_200, helpersRefused: 6 },
    queues: { tasks: 1, outbox: 0, telemetry: 37 },
    droppedSpans: 0,
    missingPrices: ["openrouter/meta-llama/llama-4-maverick"],
    monitor: { mode: "on", payloads: "full", payloadDays: 14, spanDays: 180 },
  };
}
