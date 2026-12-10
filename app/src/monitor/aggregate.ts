/**
 * The numbers behind each CATScan screen, computed from spans, trace summaries and metric points
 * of a time range. Pure functions: the router reads the store and hands the rows in.
 */
import { ROLE_OF_PURPOSE, type ModelRole, type RoleAssignment } from "../model/providers";
import type { TelemetryStats } from "../model/store/Store";
import { SPAN_KINDS, type LayerTimes, type MetricPoint, type SpanLayer, type SpanRecord, type SpanTokens, type TraceSummary } from "../model/telemetry";
import type { Channel } from "../model/types";
import type {
  Bucket,
  ChannelsResponse,
  LayerCard,
  Latency,
  ModelRow,
  ModelsResponse,
  OverviewResponse,
  Page,
  Range,
  StoreResponse,
  SystemResponse,
  ToolsResponse,
  TraceSortKey,
  TracesResponse,
} from "./api";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export function latency(values: number[]): Latency {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

function countBy<T>(items: T[], key: (item: T) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

export function roleOf(span: SpanRecord): string {
  return ROLE_OF_PURPOSE[span.name] ?? span.name;
}

export type GateDecision = ToolsResponse["gate"][number]["decision"];

function decisionOf(span: SpanRecord): GateDecision {
  return span.attrs.decision === "refused" ? "refused" : span.attrs.decision === "approval" ? "approval" : "allowed";
}

/** Filters of the Traces list that a trace's spans answer. */
export interface TraceSpanFilter {
  tool?: string;
  site?: string;
  model?: string;
  role?: ModelRole;
  gate?: GateDecision;
  errorsIn?: SpanLayer;
}

/** Does one trace's spans hold everything the filter asks for? Model and role must be on the same call. */
export function traceHasSpans(spans: SpanRecord[], f: TraceSpanFilter): boolean {
  const call = (s: SpanRecord) => s.kind === "llm" && (!f.model || s.model === f.model) && (!f.role || roleOf(s) === f.role);
  return (
    (!f.tool || spans.some((s) => (s.kind === "tool" && s.name === f.tool) || (f.tool === "run_script" && s.kind === "script"))) &&
    (!f.site || spans.some((s) => s.site === f.site)) &&
    (!(f.model || f.role) || spans.some(call)) &&
    (!f.gate || spans.some((s) => s.kind === "gate" && decisionOf(s) === f.gate)) &&
    (!f.errorsIn || spans.some((s) => s.layer === f.errorsIn && s.status === "error"))
  );
}

/** Where a trace sits in a sorted list: its sort value (a null answer counts as -1), then its id. */
function sortPosition(t: TraceSummary, key: TraceSortKey): { at: number; id: string } {
  return { at: t[key] ?? -1, id: t.traceId };
}

/**
 * One page of `traces` sorted by `key`, after `cursor` (the `at~id` of the last row of the previous
 * page). The cursor is a position, not an offset, so a trace added meanwhile does not shift pages.
 */
export function pageTraces(
  traces: TraceSummary[],
  key: TraceSortKey,
  order: "asc" | "desc",
  cursor: { at: number; id: string } | null,
  limit: number,
): Page<TraceSummary> {
  const dir = order === "asc" ? 1 : -1;
  const compare = (a: { at: number; id: string }, b: { at: number; id: string }) =>
    dir * (a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sorted = [...traces].sort((a, b) => compare(sortPosition(a, key), sortPosition(b, key)));
  const after = cursor ? sorted.filter((t) => compare(sortPosition(t, key), cursor) > 0) : sorted;
  const items = after.slice(0, limit);
  const last = items[items.length - 1];
  const end = last && sortPosition(last, key);
  return { items, nextCursor: after.length > limit && end ? `${end.at}~${end.id}` : null };
}

function tokensOf(spans: SpanRecord[]): SpanTokens {
  return {
    input: sum(spans.map((s) => s.tokens?.input ?? 0)),
    output: sum(spans.map((s) => s.tokens?.output ?? 0)),
    cacheRead: sum(spans.map((s) => s.tokens?.cacheRead ?? 0)),
    cacheWrite: sum(spans.map((s) => s.tokens?.cacheWrite ?? 0)),
  };
}

/** Cache read tokens over all input tokens (fresh + cache read + cache write). */
export function cacheHitRate(spans: SpanRecord[]): number {
  const t = tokensOf(spans);
  const all = t.input + t.cacheRead + t.cacheWrite;
  return all > 0 ? t.cacheRead / all : 0;
}

/** Buckets of an hour for a range up to two days, of a day beyond. */
function bucketSize(range: Range): number {
  return range.to - range.from <= 2 * DAY ? HOUR : DAY;
}

function buckets<T>(range: Range, size: number, items: T[], at: (item: T) => number, value: (group: T[]) => number): Bucket[] {
  const start = Math.floor(range.from / size) * size;
  const out: Bucket[] = [];
  for (let t = start; t < range.to; t += size) out.push({ t, value: 0 });
  for (const [k, group] of groupBy(items, (i) => String(Math.floor(at(i) / size) * size))) {
    const b = out.find((x) => x.t === Number(k));
    if (b) b.value = value(group);
  }
  return out;
}

function layerOfSpans(spans: SpanRecord[], layer: LayerCard["layer"]): SpanRecord[] {
  if (layer === "ai") return spans.filter((s) => s.kind === "llm");
  if (layer === "tools") return spans.filter((s) => s.kind === "tool");
  if (layer === "channel") return spans.filter((s) => SPAN_KINDS[s.kind] === "channel");
  return [];
}

export function sumLayers(summaries: TraceSummary[]): LayerTimes {
  const out: LayerTimes = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
  for (const s of summaries) for (const k of Object.keys(out) as Array<keyof LayerTimes>) out[k] += s.layerMs[k] ?? 0;
  return out;
}

export function overview(input: {
  range: Range;
  summaries: TraceSummary[];
  spans: SpanRecord[];
  live: OverviewResponse["live"];
}): OverviewResponse {
  const { range, summaries, spans } = input;
  const llm = spans.filter((s) => s.kind === "llm");
  const layerMs = sumLayers(summaries);
  const work = sum(Object.values(layerMs));
  const cost = sum(summaries.map((s) => s.costUsd + s.afterAnswerCostUsd));
  const layers: LayerCard[] = (["channel", "ai", "tools", "store"] as const).map((layer) => {
    const ofLayer = layerOfSpans(spans, layer);
    return {
      layer,
      calls: layer === "store" ? sum(spans.map((s) => Number(s.attrs.storeCalls ?? 0))) : ofLayer.length,
      shareOfTime: work > 0 ? layerMs[layer] / work : 0,
      errors: ofLayer.filter((s) => s.status === "error").length,
      latency: latency(ofLayer.map((s) => s.durationMs)),
      costUsd: layer === "ai" ? sum(llm.map((s) => s.costUsd ?? 0)) : 0,
    };
  });
  const size = bucketSize(range);
  const answered = summaries.filter((s) => s.answerMs !== null);
  const roles = [...groupBy(llm, roleOf).entries()];
  const tools = spans.filter((s) => s.kind === "tool");
  const blocks = groupBy(
    spans.filter((s) => s.site && ((s.kind === "gate" && s.status === "blocked") || (s.kind === "tool" && s.name === "hand_off"))),
    (s) => s.site!,
  );
  return {
    range,
    requests: summaries.length,
    doneRate: summaries.length ? summaries.filter((s) => s.status === "done").length / summaries.length : 0,
    answer: latency(answered.map((s) => s.answerMs!)),
    firstUpdate: latency(summaries.filter((s) => s.firstUpdateMs !== null).map((s) => s.firstUpdateMs!)),
    costUsd: cost,
    costPerRequest: summaries.length ? cost / summaries.length : 0,
    afterAnswerCostUsd: sum(summaries.map((s) => s.afterAnswerCostUsd)),
    cacheHitRate: cacheHitRate(llm),
    layers,
    layerMs,
    ownerWaitMs: sum(summaries.map((s) => s.ownerWaitMs)),
    series: {
      answerP50: buckets(range, size, answered, (s) => s.startedAt, (g) => latency(g.map((s) => s.answerMs!)).p50),
      answerP95: buckets(range, size, answered, (s) => s.startedAt, (g) => latency(g.map((s) => s.answerMs!)).p95),
      costByRole: roles.map(([role, group]) => ({ role, buckets: buckets(range, DAY, group, (s) => s.startedAt, (g) => sum(g.map((s) => s.costUsd ?? 0))) })),
      requests: buckets(range, size, summaries, (s) => s.startedAt, (g) => g.length),
    },
    slowestTools: [...groupBy(tools, (s) => s.name).entries()]
      .map(([name, group]) => ({ name, p95: latency(group.map((s) => s.durationMs)).p95, calls: group.length }))
      .sort((a, b) => b.p95 - a.p95)
      .slice(0, 5),
    costliestRoles: roles
      .map(([role, group]) => ({ role, costUsd: sum(group.map((s) => s.costUsd ?? 0)), calls: group.length }))
      .sort((a, b) => b.costUsd - a.costUsd),
    blockingSites: [...blocks.entries()]
      .map(([site, group]) => ({ site, blocks: group.filter((s) => s.kind === "gate").length, handoffs: group.filter((s) => s.kind === "tool").length }))
      .sort((a, b) => b.blocks + b.handoffs - (a.blocks + a.handoffs))
      .slice(0, 10),
    live: input.live,
  };
}

export function traceGroups(summaries: TraceSummary[], by: "codeVersion" | "settingsHash"): NonNullable<TracesResponse["groups"]> {
  return [...groupBy(summaries, (s) => s[by] || "-").entries()].map(([key, group]) => ({
    key,
    requests: group.length,
    answer: latency(group.filter((s) => s.answerMs !== null).map((s) => s.answerMs!)),
    costPerRequest: sum(group.map((s) => s.costUsd + s.afterAnswerCostUsd)) / group.length,
    doneRate: group.filter((s) => s.status === "done").length / group.length,
  }));
}

export function models(spans: SpanRecord[]): ModelsResponse {
  const llm = spans.filter((s) => s.kind === "llm");
  const rows: ModelRow[] = [...groupBy(llm, (s) => `${roleOf(s)}\u0000${s.model ?? "unknown"}`).values()].map((group) => ({
    role: roleOf(group[0]),
    providerId: group.find((s) => s.providerId)?.providerId ?? null,
    model: group[0].model ?? "unknown",
    calls: group.length,
    errors: group.filter((s) => s.status === "error").length,
    tokens: tokensOf(group),
    costUsd: sum(group.map((s) => s.costUsd ?? 0)),
    latency: latency(group.map((s) => s.durationMs)),
    stopReasons: countBy(group, (s) => (typeof s.attrs.stopReason === "string" ? s.attrs.stopReason : null)),
    cacheHitRate: cacheHitRate(group),
  }));
  const turnOf = new Map(spans.filter((s) => s.kind === "turn").map((s) => [s.spanId, Number(s.attrs.turn)]));
  const promptTokens = (s: SpanRecord) => (s.tokens ? s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite : 0);
  const loops = llm.filter((s) => s.name === "loop" && s.tokens && s.parentSpanId && turnOf.has(s.parentSpanId));
  const inputByTurn = [...groupBy(loops, (s) => String(turnOf.get(s.parentSpanId!))).entries()]
    .map(([turn, group]) => {
      const l = latency(group.map(promptTokens));
      return { turn: Number(turn), p50: l.p50, p95: l.p95 };
    })
    .sort((a, b) => a.turn - b.turn);
  return {
    rows: rows.sort((a, b) => b.costUsd - a.costUsd),
    inputByTurn,
    largest: [...llm].sort((a, b) => promptTokens(b) - promptTokens(a)).slice(0, 10),
    slowest: [...llm].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
  };
}

export function tools(spans: SpanRecord[]): ToolsResponse {
  const toolSpans = spans.filter((s) => s.kind === "tool");
  const toolSelf = sum(toolSpans.map((s) => s.selfMs));
  const gates = spans.filter((s) => s.kind === "gate");
  const approvals = spans.filter((s) => s.kind === "wait" && s.name === "approval");
  const helpers = spans.filter((s) => s.kind === "helper");
  const moves = spans.filter((s) => s.kind === "seek.move");
  const seeks = spans.filter((s) => s.kind === "tool" && s.name === "seek");
  const movesOf = groupBy(moves, (s) => s.parentSpanId ?? "");
  const lastOutcome = (seek: SpanRecord) => {
    const list = (movesOf.get(seek.spanId) ?? []).sort((a, b) => a.startedAt - b.startedAt);
    return list.length ? String(list[list.length - 1].attrs.outcome ?? "") : "";
  };
  const engine = spans.filter((s) => s.kind === "engine" && s.site);
  const sites = new Set([...engine, ...gates, ...toolSpans].map((s) => s.site).filter((s): s is string => Boolean(s)));
  return {
    tools: [...groupBy(toolSpans, (s) => `${s.name}\u0000${s.agent.startsWith("helper-") ? "helper" : "lead"}`).values()].map((group) => ({
      name: group[0].name,
      agent: group[0].agent.startsWith("helper-") ? ("helper" as const) : ("lead" as const),
      calls: group.length,
      errors: group.filter((s) => s.status === "error").length,
      latency: latency(group.map((s) => s.durationMs)),
      shareOfTime: toolSelf > 0 ? sum(group.map((s) => s.selfMs)) / toolSelf : 0,
    })),
    gate: [...groupBy(gates, (s) => `${String(s.attrs.rule ?? "none")}\u0000${decisionOf(s)}`).values()].map((group) => ({
      rule: String(group[0].attrs.rule ?? "none"),
      decision: decisionOf(group[0]),
      count: group.length,
    })),
    approvals: {
      count: approvals.length,
      approved: approvals.filter((s) => s.attrs.outcome === "approved").length,
      denied: approvals.filter((s) => s.attrs.outcome === "denied" || s.attrs.outcome === "locked").length,
      expired: approvals.filter((s) => s.attrs.outcome === "expired").length,
      wait: latency(approvals.map((s) => s.durationMs)),
    },
    helpers: {
      count: helpers.length,
      byStatus: countBy(helpers, (s) => String(s.attrs.status ?? s.status)),
      duration: latency(helpers.map((s) => s.durationMs)),
      turns: latency(helpers.map((s) => Number(s.attrs.turns ?? 0))),
      memoryRefused: helpers.filter((s) => s.attrs.reason === "memory").length,
    },
    seek: {
      count: seeks.length,
      found: seeks.filter((s) => lastOutcome(s) === "found").length,
      notFound: seeks.filter((s) => lastOutcome(s) === "not_found").length,
      moves: latency(seeks.map((s) => (movesOf.get(s.spanId) ?? []).length)),
    },
    sites: [...sites].map((site) => {
      const here = engine.filter((s) => s.site === site);
      return {
        site,
        opens: here.filter((s) => s.name === "open").length,
        open: latency(here.filter((s) => s.name === "open").map((s) => s.durationMs)),
        read: latency(here.filter((s) => s.name === "snapshot" || s.name === "pageState").map((s) => s.durationMs)),
        // Bot checks are detected on the lead's snapshots only and are not yet a span of their own.
        botChecks: 0,
        handoffs: toolSpans.filter((s) => s.site === site && s.name === "hand_off").length,
        blocks: gates.filter((s) => s.site === site && s.status === "blocked").length,
      };
    }).sort((a, b) => b.opens + b.blocks - (a.opens + a.blocks)),
  };
}

export function channels(spans: SpanRecord[], summaries: TraceSummary[]): ChannelsResponse {
  const ins = spans.filter((s) => s.kind === "channel.in" && typeof s.attrs.channel === "string");
  const outs = spans.filter((s) => s.kind === "channel.out");
  const names = new Set<Channel>([
    ...ins.map((s) => s.attrs.channel as Channel),
    ...outs.map((s) => (s.attrs.channel ?? s.name) as Channel),
    ...summaries.map((s) => s.channel).filter((c): c is Channel => c !== null),
  ]);
  const calls = spans.filter((s) => s.kind === "call");
  const toolTrips = spans.filter((s) => s.kind === "channel.edge" && s.name.startsWith("phone tool "));
  const byTrace = groupBy(spans.filter((s) => s.kind === "channel.in" || s.kind === "channel.out"), (s) => s.traceId);
  const paths = new Map<string, { from: Channel; routing: string; to: Channel[]; count: number }>();
  for (const group of byTrace.values()) {
    const first = group.filter((s) => s.kind === "channel.in" && typeof s.attrs.channel === "string").sort((a, b) => a.startedAt - b.startedAt)[0];
    if (!first) continue;
    const to = [...new Set(group.filter((s) => s.kind === "channel.out" && s.status === "ok").map((s) => (s.attrs.channel ?? s.name) as Channel))].sort();
    const routing = String(first.attrs.routing ?? "unknown");
    const key = `${String(first.attrs.channel)}|${routing}|${to.join(",")}`;
    const p = paths.get(key) ?? { from: first.attrs.channel as Channel, routing, to, count: 0 };
    p.count += 1;
    paths.set(key, p);
  }
  return {
    channels: [...names].map((channel) => {
      const inbound = ins.filter((s) => s.attrs.channel === channel);
      const outbound = outs.filter((s) => (s.attrs.channel ?? s.name) === channel);
      const mine = summaries.filter((s) => s.channel === channel);
      return {
        channel,
        inbound: inbound.length,
        routing: countBy(inbound, (s) => String(s.attrs.routing ?? "unknown")),
        queue: latency(mine.map((s) => s.queueMs)),
        firstUpdate: latency(mine.filter((s) => s.firstUpdateMs !== null).map((s) => s.firstUpdateMs!)),
        answer: latency(mine.filter((s) => s.answerMs !== null).map((s) => s.answerMs!)),
        outbound: outbound.length,
        failed: outbound.filter((s) => s.status === "error").length,
        retries: outbound.filter((s) => Number(s.attrs.attempt ?? 1) > 1).length,
        delivery: latency(outbound.map((s) => s.durationMs)),
      };
    }),
    phone: {
      calls: calls.length,
      answeredLive: calls.filter((s) => s.attrs.answered === "live").length,
      callbacks: calls.filter((s) => s.attrs.answered === "callback").length,
      voicemail: calls.filter((s) => /voicemail/i.test(String(s.attrs.endedReason ?? ""))).length,
      toolRoundTrip: latency(toolTrips.map((s) => s.durationMs)),
    },
    paths: [...paths.values()].sort((a, b) => b.count - a.count),
  };
}

/** Per-minute totals of one name, averaged per minute (the samples behind a store method's latency). */
function perMinuteMeans(points: MetricPoint[]): number[] {
  return points.filter((p) => p.count > 0).map((p) => p.value / p.count);
}

export function storeView(metrics: MetricPoint[], stats: TelemetryStats): StoreResponse {
  const methods = groupBy(metrics.filter((p) => p.name.startsWith("store.")), (p) => p.name.slice("store.".length));
  const rows = (table: string) => stats.tables.find((t) => t.table === table)?.rows ?? 0;
  const cleanups = metrics.filter((p) => p.name.startsWith("telemetry.cleanup."));
  return {
    methods: [...methods.entries()]
      .map(([method, points]) => ({
        method,
        calls: sum(points.map((p) => p.count)),
        // Per-minute means: the store keeps sums per minute, not each call.
        latency: { ...latency(perMinuteMeans(points)), count: sum(points.map((p) => p.count)) },
        totalMs: sum(points.map((p) => p.value)),
      }))
      .sort((a, b) => b.totalMs - a.totalMs),
    tables: stats.tables,
    memory: {
      episodes: rows("episodes"),
      skills: rows("skills"),
      facts: rows("persona_facts"),
      retrievals: stats.retrievals.length,
      packedTokens: latency(stats.retrievals.map((r) => r.totalTokens)),
      cacheHitRate: stats.retrievals.length ? stats.retrievals.filter((r) => r.packed > 0).length / stats.retrievals.length : 0,
    },
    telemetry: {
      spans: stats.telemetry.spans,
      payloads: stats.telemetry.payloads,
      bytes: stats.telemetry.bytes,
      oldest: stats.telemetry.oldestSpan,
      lastCleanup: cleanups.length ? Math.max(...cleanups.map((p) => p.minute)) : null,
    },
  };
}

export function system(input: {
  codeVersion: string;
  startedAt: number;
  roles: RoleAssignment[];
  metrics: MetricPoint[];
  spans: SpanRecord[];
  queues: SystemResponse["queues"];
  droppedSinceStart: number;
  monitor: SystemResponse["monitor"];
}): SystemResponse {
  const { metrics } = input;
  const named = (name: string) => metrics.filter((p) => p.name === name).sort((a, b) => a.minute - b.minute);
  const floor = named("memory.floor_mb");
  return {
    codeVersion: input.codeVersion,
    startedAt: input.startedAt,
    restarts: Math.max(0, sum(named("monitor.started").map((p) => p.count)) - 1),
    roles: input.roles,
    memory: {
      freeMb: named("memory.free_mb").map((p) => ({ t: p.minute, value: p.count ? p.value / p.count : 0 })),
      floorMb: floor.length ? floor[floor.length - 1].value / Math.max(1, floor[floor.length - 1].count) : 0,
      helpersRefused: input.spans.filter((s) => s.kind === "helper" && s.attrs.reason === "memory").length,
    },
    queues: input.queues,
    droppedSpans: Math.max(input.droppedSinceStart, sum(named("monitor.dropped_spans").map((p) => p.value))),
    missingPrices: [...new Set(metrics.filter((p) => p.name.startsWith("monitor.unpriced.")).map((p) => p.name.slice("monitor.unpriced.".length)))],
    monitor: input.monitor,
  };
}

/** The script outcomes of the range, and turns per task with and without a script. */
export function scriptStats(scripts: SpanRecord[], summaries: TraceSummary[]) {
  return {
    outcomes: countBy(scripts, (s) => String(s.attrs.outcome ?? "unknown")),
    turnsWithScript: latency(summaries.filter((s) => s.scripts > 0).map((s) => s.turns)),
    turnsWithoutScript: latency(summaries.filter((s) => s.scripts === 0).map((s) => s.turns)),
  };
}
