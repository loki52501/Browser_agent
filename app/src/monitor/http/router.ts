/**
 * The CATScan read API, mounted at /monitor/api on the private panel app only (never the public
 * phone app). Every endpoint takes ?from=&to= (epoch ms, default the last 24 hours); lists page
 * with ?cursor=&limit=. The shapes are in ../api.ts. This shell parses the query, reads the store
 * and hands the rows to the pure functions in ../aggregate.ts.
 */
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { MODEL_ROLES, type RoleAssignment } from "../../model/providers";
import type { Store, SummaryQuery } from "../../model/store/Store";
import type { SpanKind, SpanLayer, SpanPayload, SpanRecord, TraceSummary } from "../../model/telemetry";
import * as agg from "../aggregate";
import type {
  ChannelPathsResponse,
  GateResponse,
  HelpersResponse,
  LiveEvent,
  Range,
  ScriptDetailResponse,
  ScriptRow,
  ScriptsResponse,
  SpanDetailResponse,
  SystemResponse,
  ToolSitesResponse,
  TraceDetailResponse,
  TraceSortKey,
  TracesResponse,
} from "../api";
import type { HubEvent, LiveFeed, LiveHubEntry } from "../liveHub";
import { scrub } from "../scrub";
import { reattachOrphans, summarize } from "../summary";

export interface MonitorApiDeps {
  /** Every user's store for admins; a member's own store for a member. */
  store: Store;
  hub: LiveFeed;
  codeVersion: string;
  /** When this process started (epoch ms). */
  startedAt: number;
  monitor: SystemResponse["monitor"];
  /** Screenshots are served from here and nowhere else. */
  screenshotDir: string | null;
  status: () => Promise<{ activeTaskId: string | null; queuedCount: number }>;
  roles: () => RoleAssignment[];
  recorder: () => { queued: number; dropped: number };
  now?: () => number;
}

const DAY = 86_400_000;
/** Rows read for one aggregate: enough for months of one owner's use; a wider range is cut. */
const SPAN_CAP = 200_000;
const SUMMARY_CAP = 20_000;

class BadRequest extends Error {}
class NotFound extends Error {}

type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(value: unknown, name: string): number | undefined {
  const s = str(value);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new BadRequest(`${name} must be a number`);
  return n;
}

/** A query value from a closed set; anything else is refused. */
function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[]): T | undefined {
  const s = str(value);
  if (s === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(s)) throw new BadRequest(`${name} is one of ${allowed.join(", ")}`);
  return s as T;
}

const SORT_KEYS = Object.keys({
  startedAt: 0, wallMs: 0, answerMs: 0, costUsd: 0, turns: 0, llmCalls: 0, toolCalls: 0, ownerWaitMs: 0,
} satisfies Record<TraceSortKey, 0>) as TraceSortKey[];
const LAYERS = Object.keys({ channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 } satisfies Record<SpanLayer, 0>) as SpanLayer[];
const GATE_DECISIONS = Object.keys({ allowed: 0, approval: 0, refused: 0 } satisfies Record<agg.GateDecision, 0>) as agg.GateDecision[];

type SummaryFilter = Pick<SummaryQuery, "status" | "channel" | "codeVersion" | "settingsHash" | "q">;

/** GET /traces parsed: what the store answers, what the spans answer, and the order. */
interface TraceListQuery {
  summary: SummaryFilter;
  spans: agg.TraceSpanFilter;
  scripts?: "with" | "without";
  sort: TraceSortKey;
  order: "asc" | "desc";
}

function traceQueryOf(req: express.Request): TraceListQuery {
  const q = req.query;
  return {
    summary: { status: str(q.status), channel: str(q.channel), codeVersion: str(q.codeVersion), settingsHash: str(q.settingsHash), q: str(q.q) },
    spans: {
      tool: str(q.tool),
      site: str(q.site),
      model: str(q.model),
      role: oneOf(q.role, "role", MODEL_ROLES),
      gate: oneOf(q.gate, "gate", GATE_DECISIONS),
      errorsIn: oneOf(q.errorsIn, "errorsIn", LAYERS),
    },
    scripts: oneOf(q.scripts, "scripts", ["with", "without"] as const),
    sort: oneOf(q.sort, "sort", SORT_KEYS) ?? "startedAt",
    order: oneOf(q.order, "order", ["asc", "desc"] as const) ?? "desc",
  };
}

const noSpanFilter = (query: TraceListQuery) => Object.values(query.spans).every((v) => v === undefined);

/** The store pages this query itself: only summary columns, newest first. */
function storeAnswers(query: TraceListQuery): boolean {
  return noSpanFilter(query) && !query.scripts && query.sort === "startedAt" && query.order === "desc";
}

function cursorOf(cursor: string | undefined): { at: number; id: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf("~");
  const at = Number(cursor.slice(0, i));
  if (i <= 0 || !Number.isFinite(at)) throw new BadRequest("bad cursor");
  return { at, id: cursor.slice(i + 1) };
}

export function createMonitorRouter(deps: MonitorApiDeps): express.Router {
  const { store, hub } = deps;
  const now = deps.now ?? Date.now;
  const router = express.Router();

  const rangeOf = (req: express.Request): Range => {
    const to = num(req.query.to, "to") ?? now();
    const from = num(req.query.from, "from") ?? to - DAY;
    if (from >= to) throw new BadRequest("from must be before to");
    return { from, to };
  };
  const limitOf = (req: express.Request, fallback = 50): number => Math.min(500, Math.max(1, Math.floor(num(req.query.limit, "limit") ?? fallback)));

  const spansIn = async (range: Range, kinds?: SpanKind[]) => store.telemetry.querySpans({ ...range, kinds, limit: SPAN_CAP });
  const summariesIn = async (range: Range, filter: SummaryFilter = {}) =>
    (await store.telemetry.listSummaries({ ...range, ...filter, limit: SUMMARY_CAP })).items;

  /** Every trace of the range that passes the query's filters, newest first. */
  const tracesMatching = async (range: Range, query: TraceListQuery): Promise<TraceSummary[]> => {
    const summaries = (await summariesIn(range, query.summary)).filter(
      (s) => !query.scripts || (query.scripts === "with" ? s.scripts > 0 : s.scripts === 0),
    );
    if (noSpanFilter(query) || summaries.length === 0) return summaries;
    // A trace's spans run until it ends, which can be after the range: read up to the last end.
    const to = summaries.reduce((end, s) => Math.max(end, (s.endedAt ?? now()) + 1), range.to);
    const byTrace = new Map<string, SpanRecord[]>();
    for (const span of await store.telemetry.querySpans({ from: range.from, to, limit: SPAN_CAP })) {
      const list = byTrace.get(span.traceId);
      if (list) list.push(span);
      else byTrace.set(span.traceId, [span]);
    }
    return summaries.filter((s) => agg.traceHasSpans(byTrace.get(s.traceId) ?? [], query.spans));
  };

  const get = (route: string, handler: Handler) =>
    router.get(route, (req, res, next) => {
      handler(req, res).then((body) => {
        if (body !== undefined && !res.headersSent) res.json(body);
      }, next);
    });

  get("/overview", async (req) => {
    const range = rangeOf(req);
    const [summaries, spans, status] = await Promise.all([summariesIn(range), spansIn(range), deps.status().catch(() => null)]);
    return agg.overview({ range, summaries, spans, live: { activeTraceId: hub.activeTraceId() ?? status?.activeTaskId ?? null, queued: status?.queuedCount ?? 0 } });
  });

  get("/traces", async (req): Promise<TracesResponse> => {
    const range = rangeOf(req);
    const query = traceQueryOf(req);
    const groupBy = oneOf(req.query.groupBy, "groupBy", ["codeVersion", "settingsHash"] as const);
    const limit = limitOf(req);
    const cursor = str(req.query.cursor);
    if (storeAnswers(query)) {
      const page = await store.telemetry.listSummaries({ ...range, ...query.summary, limit, cursor: cursor ?? null });
      return groupBy ? { ...page, groups: agg.traceGroups(await summariesIn(range, query.summary), groupBy) } : page;
    }
    const matching = await tracesMatching(range, query);
    const page = agg.pageTraces(matching, query.sort, query.order, cursorOf(cursor), limit);
    return groupBy ? { ...page, groups: agg.traceGroups(matching, groupBy) } : page;
  });

  get("/traces/:id", async (req): Promise<TraceDetailResponse> => {
    const traceId = req.params.id as string;
    const spans = reattachOrphans(await store.telemetry.listSpans(traceId)).sort((a, b) => a.startedAt - b.startedAt);
    if (spans.length === 0) throw new NotFound("no such trace");
    return { summary: await summaryOf(traceId, spans), spans, live: hub.isOpen(traceId) };
  });

  get("/spans/:id", async (req): Promise<SpanDetailResponse> => {
    const span = await store.telemetry.getSpan(req.params.id as string);
    if (!span) throw new NotFound("no such span");
    const payload = span.hasPayload ? await withBlobs(await store.telemetry.getPayload(span.spanId)) : null;
    const { referenced, screenshot: rowShot } = await referencedRow(span);
    // A helper's tool span names its own screenshot file; the lead's tool calls keep theirs in their row.
    const screenshot = rowShot ?? (typeof span.attrs.screenshot === "string" ? span.attrs.screenshot : null);
    return { span, payload, referenced, screenshotUrl: screenshot ? screenshotUrl(screenshot) : null };
  });

  get("/models", async (req) => agg.models(await spansIn(rangeOf(req), ["llm", "turn"])));

  const toolSpans = (req: express.Request) => spansIn(rangeOf(req), ["tool", "gate", "wait", "helper", "seek.move", "engine"]);
  get("/tools", async (req) => agg.tools(await toolSpans(req)));
  get("/tools/sites", async (req): Promise<ToolSitesResponse> => ({ sites: agg.tools(await toolSpans(req)).sites }));
  get("/gate", async (req): Promise<GateResponse> => {
    const t = agg.tools(await spansIn(rangeOf(req), ["gate", "wait"]));
    return { gate: t.gate, approvals: t.approvals };
  });
  get("/helpers", async (req): Promise<HelpersResponse> => {
    const t = agg.tools(await spansIn(rangeOf(req), ["helper", "tool", "seek.move"]));
    return { helpers: t.helpers, seek: t.seek };
  });

  get("/scripts", async (req): Promise<ScriptsResponse> => {
    const range = rangeOf(req);
    const outcome = str(req.query.outcome);
    const limit = limitOf(req);
    const cursor = cursorOf(str(req.query.cursor));
    const all = (await spansIn(range, ["script"])).sort((a, b) => b.startedAt - a.startedAt || (b.spanId < a.spanId ? -1 : 1));
    const matching = all
      .filter((s) => !outcome || s.attrs.outcome === outcome)
      .filter((s) => !cursor || s.startedAt < cursor.at || (s.startedAt === cursor.at && s.spanId < cursor.id));
    const page = matching.slice(0, limit);
    const items = await Promise.all(page.map(scriptRow));
    const last = page[page.length - 1];
    return {
      items,
      nextCursor: matching.length > limit && last ? `${last.startedAt}~${last.spanId}` : null,
      ...agg.scriptStats(all, await summariesIn(range)),
    };
  });

  get("/scripts/:id", async (req): Promise<ScriptDetailResponse> => {
    const span = await store.telemetry.getSpan(req.params.id as string);
    if (!span || span.kind !== "script") throw new NotFound("no such script");
    const calls = (await store.telemetry.listSpans(span.traceId)).filter((s) => s.parentSpanId === span.spanId && s.kind === "tool");
    const row = span.ref?.table === "tool_calls" ? await store.toolCalls.get(span.ref.id) : null;
    const valueText = row?.resultJson && typeof row.resultJson.valueText === "string" ? row.resultJson.valueText : null;
    return {
      script: await scriptRow(span),
      calls,
      returned: valueText === null ? null : String(scrub(valueText).value),
      limits: {
        wallMs: Number(span.attrs.wallMs ?? 0),
        maxCalls: Number(span.attrs.maxCalls ?? 0),
        usedMs: Number(span.attrs.usedMs ?? span.durationMs),
        usedCalls: Number(span.attrs.primitiveCount ?? span.attrs.calls ?? 0),
      },
    };
  });

  const channelSpans = (req: express.Request) => spansIn(rangeOf(req), ["channel.in", "channel.out", "channel.edge", "call"]);
  get("/channels", async (req) => agg.channels(await channelSpans(req), await summariesIn(rangeOf(req))));
  get("/channels/paths", async (req): Promise<ChannelPathsResponse> => ({ paths: agg.channels(await channelSpans(req), []).paths }));

  get("/store", async (req) => {
    const range = rangeOf(req);
    return agg.storeView(await store.telemetry.listMetrics(range), await store.telemetry.stats(range));
  });

  get("/system", async (req) => {
    const range = rangeOf(req);
    const [metrics, spans, stats, status] = await Promise.all([
      store.telemetry.listMetrics(range),
      spansIn(range, ["helper"]),
      store.telemetry.stats(range),
      deps.status().catch(() => null),
    ]);
    const recorder = deps.recorder();
    return agg.system({
      codeVersion: deps.codeVersion,
      startedAt: deps.startedAt,
      roles: deps.roles(),
      metrics,
      spans,
      queues: { tasks: status?.queuedCount ?? 0, outbox: stats.outboxPending, telemetry: recorder.queued },
      droppedSinceStart: recorder.dropped,
      monitor: deps.monitor,
    });
  });

  get("/export", async (req, res) => {
    const range = rangeOf(req);
    const what = str(req.query.what) ?? "traces";
    const format = str(req.query.format) ?? "csv";
    if (what !== "traces" && what !== "spans") throw new BadRequest("what is traces or spans");
    if (format !== "csv" && format !== "ndjson") throw new BadRequest("format is csv or ndjson");
    const rows: Array<Record<string, unknown>> =
      what === "traces" ? (await tracesMatching(range, traceQueryOf(req))).map(flatSummary) : (await spansIn(range)).map(flatSpan);
    const name = `catscan-${what}-${new Date(range.from).toISOString().slice(0, 10)}.${format === "csv" ? "csv" : "ndjson"}`;
    res.set("Content-Disposition", `attachment; filename="${name}"`);
    if (format === "ndjson") {
      res.type("application/x-ndjson").send(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
    } else {
      res.type("text/csv").send(toCsv(rows, what === "traces" ? SUMMARY_COLUMNS : SPAN_COLUMNS));
    }
    return undefined;
  });

  get("/screenshot", async (req, res) => {
    const file = screenshotFile(str(req.query.path));
    // `file` is a real path inside the screenshot folder; that folder may itself be a dot folder (.staging).
    res.sendFile(file, { dotfiles: "allow" }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "no screenshot" });
    });
    return undefined;
  });

  router.get("/live", (req, res) => {
    const since = Number(str(req.query.since) ?? req.header("last-event-id") ?? 0) || 0;
    res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const send = (entry: LiveHubEntry) => res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(wire(entry.event))}\n\n`);
    for (const entry of hub.backlog(since)) send(entry);
    const unsubscribe = hub.subscribe(send);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    beat.unref?.();
    req.on("close", () => {
      unsubscribe();
      clearInterval(beat);
    });
  });

  router.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof BadRequest) res.status(400).json({ error: err.message });
    else if (err instanceof NotFound) res.status(404).json({ error: err.message });
    else res.status(500).json({ error: "internal error" });
  });

  async function summaryOf(traceId: string, spans: SpanRecord[]): Promise<TraceSummary> {
    const stored = await store.telemetry.getSummary(traceId);
    if (stored) return stored;
    const task = spans.some((s) => s.kind === "task") ? await store.tasks.get(traceId).catch(() => null) : null;
    const waits = task ? await store.telemetry.taskWaits(task.id) : { approvals: [], handoffs: [] };
    const outbox = task ? await store.outbox.listByTask(task.id) : [];
    return summarize({ traceId, spans, task, approvals: waits.approvals, handoffs: waits.handoffs, outbox, now: now() });
  }

  /** A model call's payload with its shared system prompt and tools put back in. */
  async function withBlobs(payload: SpanPayload | null): Promise<SpanPayload | null> {
    if (!payload || !payload.input || typeof payload.input !== "object") return payload;
    const input = { ...(payload.input as Record<string, unknown>) };
    for (const [key, value] of Object.entries(input)) {
      const blob = value && typeof value === "object" ? (value as { blob?: unknown }).blob : undefined;
      if (typeof blob === "string" && blob.startsWith("sha256:")) input[key] = (await store.telemetry.getPayload(blob))?.input ?? null;
    }
    return { ...payload, input };
  }

  /** The app row a span points at, scrubbed: tool input and result, reply text, delivery. */
  async function referencedRow(span: SpanRecord): Promise<{ referenced: SpanDetailResponse["referenced"]; screenshot: string | null }> {
    const ref = span.ref;
    if (!ref) return { referenced: null, screenshot: null };
    const clean = (input: unknown, output: unknown) => ({ input: scrub(input).value, output: scrub(output).value });
    try {
      if (ref.table === "tool_calls") {
        const row = await store.toolCalls.get(ref.id);
        if (!row) return { referenced: null, screenshot: null };
        return { referenced: clean(row.args, { text: row.resultText, json: row.resultJson, isError: row.isError }), screenshot: row.screenshotPath };
      }
      if (ref.table === "llm_calls") {
        const row = (await store.llmCalls.listByTask(span.traceId)).find((r) => r.id === ref.id);
        return { referenced: row ? clean({ purpose: row.purpose, turn: row.turn, model: row.model }, row.responseText) : null, screenshot: null };
      }
      if (ref.table === "outbox") {
        const row = (await store.outbox.listByTask(span.traceId)).find((r) => r.id === ref.id);
        return { referenced: row ? clean({ channel: row.channel, kind: row.kind, attempts: row.attempts }, row.payload) : null, screenshot: null };
      }
      if (ref.table === "approvals" || ref.table === "handoffs") {
        const waits = await store.telemetry.taskWaits(span.traceId);
        const a = waits.approvals.find((r) => r.id === ref.id);
        const h = waits.handoffs.find((r) => r.id === ref.id);
        if (a) return { referenced: clean({ level: a.level, site: a.site, step: a.step }, { summary: a.summary, status: a.status }), screenshot: null };
        if (h) return { referenced: clean({ reason: h.reason }, { status: h.status }), screenshot: null };
      }
    } catch {
      // A trace id that is not a task id: nothing referenced.
    }
    return { referenced: null, screenshot: null };
  }

  async function scriptRow(span: SpanRecord): Promise<ScriptRow> {
    const row = span.ref?.table === "tool_calls" ? await store.toolCalls.get(span.ref.id).catch(() => null) : null;
    const summary = await store.telemetry.getSummary(span.traceId);
    const goal = summary?.goal ?? (await store.tasks.get(span.traceId).catch(() => null))?.goal ?? "";
    const code = typeof row?.args.code === "string" ? row.args.code : "";
    return {
      spanId: span.spanId,
      traceId: span.traceId,
      toolCallId: span.ref?.id ?? null,
      request: goal,
      purpose: String(span.attrs.purpose ?? ""),
      code: String(scrub(code).value),
      lines: Number(span.attrs.lines ?? (code ? code.split("\n").length : 0)),
      outcome: String(span.attrs.outcome ?? "unknown"),
      durationMs: span.durationMs,
      calls: Number(span.attrs.calls ?? 0),
      primitives: (span.attrs.primitives as Record<string, number> | undefined) ?? {},
      startedAt: span.startedAt,
    };
  }

  /** The real path of a screenshot inside the screenshot folder; anything else is refused. */
  function screenshotFile(requested: string | undefined): string {
    if (!deps.screenshotDir || !requested) throw new NotFound("no screenshot");
    if (!/\.(png|jpe?g)$/i.test(requested)) throw new BadRequest("not a screenshot");
    let dir: string;
    let file: string;
    try {
      dir = fs.realpathSync(deps.screenshotDir);
      file = fs.realpathSync(path.resolve(deps.screenshotDir, requested));
    } catch {
      throw new NotFound("no screenshot");
    }
    if (!file.startsWith(dir + path.sep)) throw new BadRequest("outside the screenshot folder");
    return file;
  }

  function wire(event: HubEvent): LiveEvent {
    if (event.type !== "helper") return event;
    const { screenshot, ...rest } = event;
    return { ...rest, screenshotUrl: screenshot ? screenshotUrl(screenshot) : null };
  }

  function screenshotUrl(file: string): string | null {
    if (!deps.screenshotDir) return null;
    const relative = path.relative(path.resolve(deps.screenshotDir), path.resolve(deps.screenshotDir, file));
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return `/monitor/api/screenshot?path=${encodeURIComponent(relative)}`;
  }

  return router;
}

const SUMMARY_COLUMNS = [
  "traceId", "taskId", "channel", "goal", "status", "startedAt", "endedAt", "wallMs", "workMs", "queueMs", "firstUpdateMs", "answerMs",
  "ownerWaitMs", "layer.channel", "layer.ai", "layer.tools", "layer.store", "layer.owner", "layer.runner", "llmCalls", "toolCalls",
  "toolErrors", "tokens.input", "tokens.output", "tokens.cacheRead", "tokens.cacheWrite", "costUsd", "afterAnswerCostUsd", "turns",
  "helpers", "scripts", "gateBlocks", "approvals", "handoffs", "codeVersion", "settingsHash",
];

const SPAN_COLUMNS = [
  "spanId", "traceId", "parentSpanId", "kind", "layer", "name", "agent", "phase", "status", "error", "startedAt", "durationMs", "selfMs",
  "model", "tokens.input", "tokens.output", "tokens.cacheRead", "tokens.cacheWrite", "costUsd", "site", "ref.table", "ref.id", "attrs",
];

function flatSummary(s: TraceSummary): Record<string, unknown> {
  return {
    ...Object.fromEntries(SUMMARY_COLUMNS.filter((c) => !c.includes(".")).map((c) => [c, (s as unknown as Record<string, unknown>)[c]])),
    startedAt: new Date(s.startedAt).toISOString(),
    endedAt: s.endedAt === null ? null : new Date(s.endedAt).toISOString(),
    ...Object.fromEntries(Object.entries(s.layerMs).map(([k, v]) => [`layer.${k}`, v])),
    ...Object.fromEntries(Object.entries(s.tokens).map(([k, v]) => [`tokens.${k}`, v])),
  };
}

function flatSpan(s: SpanRecord): Record<string, unknown> {
  return {
    ...Object.fromEntries(SPAN_COLUMNS.filter((c) => !c.includes(".") && c !== "attrs").map((c) => [c, (s as unknown as Record<string, unknown>)[c]])),
    startedAt: new Date(s.startedAt).toISOString(),
    "tokens.input": s.tokens?.input ?? null,
    "tokens.output": s.tokens?.output ?? null,
    "tokens.cacheRead": s.tokens?.cacheRead ?? null,
    "tokens.cacheWrite": s.tokens?.cacheWrite ?? null,
    "ref.table": s.ref?.table ?? null,
    "ref.id": s.ref?.id ?? null,
    attrs: s.attrs,
  };
}

/** RFC 4180 CSV; nested values as JSON; a cell a spreadsheet would run as a formula is quoted as text. */
export function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    let text = typeof value === "object" ? JSON.stringify(value) : String(value);
    if (/^[=+\-@\t\r]/.test(text) && typeof value === "string") text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}
