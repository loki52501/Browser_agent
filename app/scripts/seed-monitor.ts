/**
 * Fills a database schema with realistic CATScan traces (spans, payloads, summaries, metrics, and
 * the task, llm_calls and tool_calls rows they point at) for building and reviewing the screens.
 * It never writes to the app's own schema: --schema is required, created if missing and migrated.
 *
 *   npm run seed:monitor -- --schema catscan_demo [--traces 300] [--days 7] [--seed 7]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { runMigrations } from "../src/model/store/migrator";
import type { UserId } from "../src/model/accounts";
import { createPgStores, ownerUserId } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { AgentName, MetricPoint, SpanKind, SpanPayload, SpanRecord, SpanStatus, SpanTokens } from "../src/model/telemetry";
import { SPAN_KINDS } from "../src/model/telemetry";
import type { Channel, TaskRecord, TerminalTaskStatus } from "../src/model/types";
import { costUsd } from "../src/monitor/pricing";
import { summarize } from "../src/monitor/summary";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

/** Deterministic random numbers (mulberry32), so a seed gives the same data every time. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    between: (lo: number, hi: number) => Math.round(lo + next() * (hi - lo)),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
    weighted: <T>(items: ReadonlyArray<readonly [T, number]>): T => {
      let r = next() * items.reduce((n, [, w]) => n + w, 0);
      for (const [item, w] of items) if ((r -= w) <= 0) return item;
      return items[items.length - 1][0];
    },
    uuid: () => {
      const hex = Array.from({ length: 32 }, () => Math.floor(next() * 16).toString(16)).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    },
  };
}
type Rng = ReturnType<typeof rng>;

const SITES = ["fandango.com", "amctheatres.com", "regmovies.com", "en.wikipedia.org", "imdb.com", "opentable.com", "yelp.com", "letterboxd.com"];
const GOALS = [
  "Which theater near Berkeley has the most back-row seats for Dune tonight?",
  "Find a table for two at an Italian place in Oakland on Friday at 7",
  "What year did Python, Rust and Go first appear?",
  "Compare AMC and Regal showtimes for the new Pixar film on Saturday",
  "Is the Emeryville Target open on Sunday evening?",
  "Write my Letterboxd review of the film from what I said on the call",
  "Book two seats for the 7:10 show if they are under $20",
  "What are the best-rated ramen places in San Francisco?",
];
const RULES = ["navigation", "read-only", "money-in-play", "post-submit", "ad-refused", "consent"];
const LEAD = "claude-opus-5-5";
const FAST = "claude-haiku-5-5";

interface SpanOpts {
  parent?: SpanRecord | null;
  agent?: AgentName;
  phase?: "answer" | "after_answer";
  status?: SpanStatus;
  error?: string | null;
  model?: string | null;
  tokens?: SpanTokens | null;
  site?: string | null;
  ref?: SpanRecord["ref"];
  attrs?: Record<string, unknown>;
}

/** Builds one trace's spans; self times are worked out from the children at the end. */
class TraceBuilder {
  readonly spans: SpanRecord[] = [];
  readonly payloads: SpanPayload[] = [];
  constructor(
    readonly traceId: string,
    private readonly userId: UserId,
    private readonly r: Rng,
  ) {}

  add(kind: SpanKind, name: string, start: number, durationMs: number, o: SpanOpts = {}): SpanRecord {
    const tokens = o.tokens ?? null;
    const span: SpanRecord = {
      spanId: this.r.uuid(),
      traceId: this.traceId,
      userId: this.userId,
      parentSpanId: o.parent?.spanId ?? null,
      kind,
      layer: SPAN_KINDS[kind],
      name,
      agent: o.agent ?? o.parent?.agent ?? "lead",
      phase: o.phase ?? o.parent?.phase ?? "answer",
      status: o.status ?? "ok",
      error: o.error ?? null,
      startedAt: start,
      durationMs: Math.max(0, Math.round(durationMs)),
      selfMs: 0,
      model: o.model ?? null,
      providerId: o.model ? "anthropic" : null,
      tokens,
      costUsd: o.model && tokens ? costUsd(o.model, tokens) : null,
      site: o.site ?? null,
      ref: o.ref ?? null,
      attrs: o.attrs ?? {},
      hasPayload: false,
    };
    this.spans.push(span);
    return span;
  }

  payload(span: SpanRecord, input: unknown, output: unknown): void {
    span.hasPayload = true;
    const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? "null");
    this.payloads.push({ spanId: span.spanId, traceId: this.traceId, input, output, inputBytes: size(input), outputBytes: size(output) });
  }

  finish(): void {
    for (const s of this.spans) {
      const kids = this.spans
        .filter((c) => c.parentSpanId === s.spanId)
        .map((c): [number, number] => [Math.max(c.startedAt, s.startedAt), Math.min(c.startedAt + c.durationMs, s.startedAt + s.durationMs)])
        .filter(([a, b]) => b > a)
        .sort((x, y) => x[0] - y[0]);
      let covered = 0;
      let cs = -1;
      let ce = -1;
      for (const [a, b] of kids) {
        if (a > ce) {
          covered += ce - cs;
          cs = a;
          ce = b;
        } else ce = Math.max(ce, b);
      }
      covered += ce - cs;
      s.selfMs = Math.max(0, s.durationMs - covered);
    }
  }
}

function llmTokens(r: Rng, turn: number, lead: boolean): SpanTokens {
  return lead
    ? { input: r.between(800, 3_000), output: r.between(80, 650), cacheRead: 6_000 + turn * r.between(1_500, 4_000), cacheWrite: turn === 1 ? r.between(4_000, 7_000) : r.between(0, 1_200) }
    : { input: r.between(1_500, 9_000), output: r.between(30, 300), cacheRead: r.between(0, 4_000), cacheWrite: r.between(0, 900) };
}

interface ToolRow {
  id: string;
  turn: number;
  toolName: string;
  args: Record<string, unknown>;
  resultText: string;
  resultJson: Record<string, unknown> | null;
  isError: boolean;
  durationMs: number;
  parentToolCallId?: string;
}

interface SeededTrace {
  task: TaskRecord;
  builder: TraceBuilder;
  toolRows: ToolRow[];
  llmRows: Array<{ id: string; turn: number; purpose: "loop" | "completion_check"; span: SpanRecord }>;
  outboxSentAt: number;
}

/** One request, from the message in to the answer out. */
function buildTrace(r: Rng, userId: UserId, start: number, codeVersion: string, settingsHash: string): SeededTrace {
  const traceId = r.uuid();
  const b = new TraceBuilder(traceId, userId, r);
  const channel = r.weighted<Channel>([["telegram", 45], ["phone", 25], ["panel", 25], ["terminal", 5]]);
  const goal = r.pick(GOALS);
  const site = r.pick(SITES);
  const toolRows: ToolRow[] = [];
  const llmRows: SeededTrace["llmRows"] = [];
  const queued = r.chance(0.1);

  b.add("channel.in", channel, start, r.between(4, 40), { agent: "system", attrs: { entry: "message", channel, textLength: goal.length, routing: queued ? "queued_task" : "started_task" } });
  const runStart = start + 30 + (queued ? r.between(20_000, 240_000) : 0);
  const root = b.add("task", goal, runStart, 0, {
    agent: "lead",
    attrs: { channel, mode: "ai", codeVersion, settingsHash, settings: { plannerModel: LEAD, helperModel: FAST, seekModel: FAST } },
  });
  let t = runStart;
  const turns = r.between(2, 9);
  let status: TaskRecord["status"] = "done";
  let firstUpdate: number | null = null;

  const tool = (turnSpan: SpanRecord, turn: number, name: string, dur: number, o: SpanOpts & { args?: Record<string, unknown>; parentRow?: string } = {}) => {
    const id = r.uuid();
    const span = b.add("tool", name, t, dur, { parent: turnSpan, ref: { table: "tool_calls", id }, site: o.site, status: o.status, attrs: { turn, ...(o.attrs ?? {}) } });
    toolRows.push({ id, turn, toolName: name, args: o.args ?? {}, resultText: `${name} ${o.status === "error" ? "failed" : "ok"}`, resultJson: null, isError: o.status === "error", durationMs: span.durationMs, ...(o.parentRow ? { parentToolCallId: o.parentRow } : {}) });
    return { span, id };
  };

  for (let turn = 1; turn <= turns; turn++) {
    const last = turn === turns;
    const turnSpan = b.add("turn", `turn ${turn}`, t, 0, { parent: root, attrs: { turn, storeMs: r.between(4, 40), storeCalls: r.between(3, 12) } });
    t += r.between(40, 400); // context build and memory look-up
    const loopDur = r.between(1_200, 9_000);
    const loopFails = r.chance(0.015);
    const loop = b.add("llm", "loop", t, loopDur, { parent: turnSpan, model: LEAD, status: loopFails ? "error" : "ok", error: loopFails ? "529 overloaded" : null, tokens: loopFails ? null : llmTokens(r, turn, true), attrs: { stopReason: "tool_use", effort: "low" } });
    if (!loopFails) {
      llmRows.push({ id: r.uuid(), turn, purpose: "loop", span: loop });
      // As the capture stores a lead call (shared system and tools put back): runner/checkpoint.ts's text first.
      const input = {
        system: [{ type: "text", text: "You are the lead agent. Work toward the owner's goal with the tools below." }],
        tools: ["web_search", "observe", "act", "read_page", "run_helpers", "run_script", "seek", "send_message", "finish"].map((name) => ({ name, description: `The ${name} tool.`, input_schema: { type: "object" } })),
        messages: [{ role: "user", content: [{ type: "text", text: `[Checkpoint]\nGoal: ${goal}\nCriteria: (none recorded yet)\nChecked: (none yet)` }] }],
      };
      b.payload(loop, input, [{ type: "text", text: "Looking" }]);
    }
    loop.ref = loopFails ? null : { table: "llm_calls", id: llmRows[llmRows.length - 1].id };
    t += loopDur;

    if (last) {
      const fin = tool(turnSpan, turn, "finish", 0, { args: { status: "done" } });
      const checkDur = r.between(900, 3_500);
      const check = b.add("llm", "completion_check", t + 5, checkDur, { parent: fin.span, model: LEAD, tokens: llmTokens(r, turn, false), attrs: { stopReason: "end_turn" } });
      llmRows.push({ id: r.uuid(), turn, purpose: "completion_check", span: check });
      check.ref = { table: "llm_calls", id: llmRows[llmRows.length - 1].id };
      fin.span.durationMs = checkDur + 30;
      status = r.weighted([["done", 80], ["unconfirmed", 8], ["could_not", 8], ["failed", 4]]);
      t += fin.span.durationMs;
      turnSpan.durationMs = t - turnSpan.startedAt;
      break;
    }

    const what = turn === 1 ? "web_search" : r.weighted([["observe", 25], ["act", 25], ["web_search", 10], ["read_page", 10], ["run_helpers", 10], ["run_script", 12], ["seek", 6], ["send_message", 2]]);
    if (what === "web_search" || what === "read_page") {
      const dur = r.between(500, 3_000);
      const { span } = tool(turnSpan, turn, what, dur, { args: { queries: ["q"] } });
      b.add("web", what === "web_search" ? "search" : "extract", t + 10, dur - 30, { parent: span, attrs: { queries: 2 } });
    } else if (what === "observe") {
      const dur = r.between(400, 3_200);
      const { span } = tool(turnSpan, turn, "observe", dur, { site });
      b.add("engine", "snapshot", t + 20, dur - 60, { parent: span, site });
    } else if (what === "act") {
      const decision = r.weighted([["allowed", 85], ["approval", 10], ["refused", 5]] as const);
      const waitMs = decision === "approval" ? r.between(5_000, 120_000) : 0;
      const gateDur = r.between(60, 900);
      const actDur = gateDur + waitMs + r.between(300, 2_500);
      const { span } = tool(turnSpan, turn, "act", actDur, { site, status: decision === "refused" ? "error" : "ok" });
      const g = b.add("gate", "click", t + 5, gateDur, { parent: span, site, status: decision === "refused" ? "blocked" : "ok", attrs: { decision, rule: decision === "refused" ? "ad-refused" : r.pick(RULES), probeMs: gateDur - 20 } });
      if (decision === "approval") {
        const outcome = r.weighted([["approved", 75], ["denied", 15], ["expired", 10]]);
        b.add("wait", "approval", g.startedAt + gateDur + 50, waitMs, { parent: span, status: outcome === "approved" ? "ok" : outcome === "expired" ? "timeout" : "blocked", ref: { table: "approvals", id: r.uuid() }, attrs: { outcome } });
        if (firstUpdate === null) firstUpdate = g.startedAt + gateDur + 400;
      }
      if (decision !== "refused") b.add("engine", "act", t + gateDur + waitMs + 100, actDur - gateDur - waitMs - 150, { parent: span, site });
    } else if (what === "run_helpers") {
      const n = r.between(1, 4);
      const dur = r.between(25_000, 120_000);
      const { span } = tool(turnSpan, turn, "run_helpers", dur);
      for (let i = 1; i <= n; i++) {
        const agent = `helper-${i}` as AgentName;
        const helperStatus = r.weighted([["done", 70], ["blocked", 15], ["timeout", 10], ["failed", 5]]);
        const memory = helperStatus === "blocked" && r.chance(0.3);
        const hDur = r.between(dur * 0.5, dur - 200);
        const helper = b.add("helper", `helper ${i}`, t + 20, hDur, {
          parent: span,
          agent,
          status: helperStatus === "done" ? "ok" : helperStatus === "failed" ? "error" : (helperStatus as SpanStatus),
          attrs: { brief: `Check ${r.pick(SITES)}`, status: helperStatus, turns: r.between(2, 7), ...(memory ? { reason: "memory" } : {}) },
        });
        let ht = t + 60;
        const hSite = r.pick(SITES);
        while (ht < t + 20 + hDur - 3_000) {
          const callDur = r.between(700, 3_000);
          const call = b.add("llm", "helper.turn", ht, callDur, { parent: helper, model: FAST, tokens: llmTokens(r, 1, false), attrs: { stopReason: "tool_use" } });
          ht += callDur;
          const hTool = r.weighted([["web_search", 30], ["read_page", 30], ["observe", 25], ["act", 15]]);
          const toolDur = r.between(400, 4_000);
          const ts = b.add("tool", hTool, ht, toolDur, { parent: helper, site: hTool === "observe" || hTool === "act" ? hSite : null, status: r.chance(0.06) ? "error" : "ok", attrs: { turn: 1 } });
          b.payload(ts, { query: "seats" }, `${hTool} result`);
          if (hTool === "observe") b.add("engine", "snapshot", ht + 10, toolDur - 30, { parent: ts, site: hSite });
          void call;
          ht += toolDur + 50;
        }
      }
    } else if (what === "run_script") {
      const outcome = r.weighted([["ok", 75], ["paused_for_approval", 8], ["blocked", 5], ["timeout", 4], ["error", 6], ["call_cap", 2]]);
      const calls = r.between(2, 6);
      const dur = r.between(2_000, 20_000);
      const run = tool(turnSpan, turn, "run_script", dur, { status: outcome === "ok" ? "ok" : "error", args: { purpose: "Compare the sites", code: "" } });
      const code = `const [a, b] = await parallel(() => search(["${r.pick(SITES)}"]), () => search(["showtimes"]));\nawait open(a.data.urls[0]);\nconst page = await observe();\nreturn { a: a.text.length, b: b.text.length, page: page.text.slice(0, 200) };`;
      const row = toolRows.find((x) => x.id === run.id)!;
      row.args = { purpose: "Compare the sites", code };
      row.resultJson = { status: outcome, valueText: outcome === "ok" ? '{"a":812,"b":640}' : undefined, primitiveCount: calls };
      const script = b.add("script", "Compare the sites", t + 20, dur - 60, {
        parent: run.span,
        status: outcome === "ok" ? "ok" : outcome === "timeout" ? "timeout" : outcome === "blocked" || outcome === "paused_for_approval" ? "blocked" : "error",
        ref: { table: "tool_calls", id: run.id },
        attrs: { purpose: "Compare the sites", lines: 4, chars: code.length, outcome, calls, primitiveCount: calls, primitives: { search: 2, open: 1, observe: Math.max(0, calls - 3) }, usedMs: dur - 60, wallMs: 90_000, maxCalls: 40 },
      });
      let st = t + 40;
      for (let i = 0; i < calls; i++) {
        const name = i < 2 ? "web_search" : i === 2 ? "act" : "observe";
        const cDur = r.between(300, Math.max(400, (dur - 200) / calls));
        const parallel = i === 1;
        const childStart = parallel ? st - cDur : st;
        const id = r.uuid();
        b.add("tool", name, Math.max(script.startedAt, childStart), cDur, { parent: script, ref: { table: "tool_calls", id }, site: name === "web_search" ? null : site, attrs: { turn, primitive: name === "web_search" ? "search" : name === "act" ? "open" : "observe" } });
        toolRows.push({ id, turn, toolName: name, args: {}, resultText: `${name} ok`, resultJson: null, isError: false, durationMs: cDur, parentToolCallId: run.id });
        if (!parallel) st += cDur;
      }
    } else if (what === "seek") {
      const moves = r.between(1, 6);
      const dur = moves * r.between(1_200, 3_500);
      const { span } = tool(turnSpan, turn, "seek", dur, { site });
      const per = dur / moves;
      const found = r.chance(0.7);
      for (let m = 1; m <= moves; m++) {
        const move = b.add("seek.move", `move ${m}`, t + (m - 1) * per, per - 20, { parent: span, attrs: { move: m === moves ? (found ? "found" : "not_found") : "scroll", outcome: m === moves ? (found ? "found" : "not_found") : "ok scroll down" } });
        b.add("llm", "seek.move", move.startedAt + 300, per - 500, { parent: move, model: FAST, tokens: llmTokens(r, 1, false), attrs: { stopReason: "tool_use" } });
        b.add("engine", "snapshot", move.startedAt + 10, 280, { parent: move, site });
      }
    } else {
      tool(turnSpan, turn, "send_message", r.between(5, 40), { args: { channel } });
      firstUpdate ??= t + 300;
    }
    const turnEnd = b.spans.filter((s) => s.parentSpanId === turnSpan.spanId).reduce((n, s) => Math.max(n, s.startedAt + s.durationMs), t);
    t = turnEnd + r.between(10, 80);
    turnSpan.durationMs = t - turnSpan.startedAt;
  }

  // After the answer: the episode and the learner, costed apart.
  const answerAt = t + r.between(100, 600);
  let at = t + 50;
  for (const purpose of ["episode.task", "learning"]) {
    const d = r.between(1_500, 6_000);
    b.add("llm", purpose, at, d, { parent: root, agent: "lead", phase: "after_answer", model: LEAD, tokens: llmTokens(r, 1, false), attrs: { stopReason: "end_turn" } });
    at += d + 20;
  }
  root.durationMs = at - root.startedAt;
  const deliveryDur = r.between(150, 900);
  const retried = r.chance(0.04);
  if (retried) b.add("channel.out", channel, answerAt - 200, 300, { agent: "system", status: "error", error: "telegram 502", ref: { table: "outbox", id: r.uuid() }, attrs: { channel, kind: "text", attempt: 1, final: true, queueMs: 20 } });
  b.add("channel.out", channel === "phone" && r.chance(0.6) ? "phone" : channel, answerAt, deliveryDur, {
    agent: "system",
    ref: { table: "outbox", id: r.uuid() },
    attrs: { channel, kind: channel === "phone" ? "answer" : "text", attempt: retried ? 2 : 1, final: true, queueMs: r.between(5, 400), ...(channel === "phone" ? { live: true } : {}) },
  });
  if (channel === "phone") {
    const answered = r.chance(0.65) ? "live" : "callback";
    b.add("call", "inbound", start - r.between(2_000, 10_000), answerAt + deliveryDur - start + r.between(5_000, 30_000), { agent: "system", attrs: { callId: `call-${r.uuid().slice(0, 8)}`, answered, endedReason: r.chance(0.08) ? "voicemail" : "customer-ended-call" } });
    b.add("channel.edge", "phone tool start_task", start - 50, r.between(60, 400), { agent: "system", attrs: { channel: "phone", type: "tool start_task" } });
  }
  b.finish();

  const iso = (ms: number) => new Date(ms).toISOString();
  const task: TaskRecord = {
    id: traceId,
    userId,
    conversationId: r.uuid(),
    channel,
    mode: "ai",
    goal,
    status,
    checkpoint: { goal, criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 },
    pendingQuestion: null,
    summary: null,
    turnCount: turns,
    consecutiveFailedTurns: 0,
    skillId: null,
    scope: "action",
    createdAt: iso(start + 20),
    startedAt: iso(runStart),
    updatedAt: iso(at),
    finishedAt: iso(t),
  };
  void firstUpdate;
  return { task, builder: b, toolRows, llmRows, outboxSentAt: answerAt + deliveryDur };
}

export interface SeedOptions {
  traces: number;
  days: number;
  seed: number;
  now?: number;
  /** Whose harness the traces belong to: the store's own user. */
  userId: UserId;
}

/** Writes the traces into `store` and returns what it wrote. */
export async function seedMonitor(store: Store, opts: SeedOptions): Promise<{ traces: number; spans: number; traceIds: string[] }> {
  const r = rng(opts.seed);
  const now = opts.now ?? Date.now();
  const from = now - opts.days * 86_400_000;
  let spanCount = 0;
  const traceIds: string[] = [];
  for (let i = 0; i < opts.traces; i++) {
    // A fifth of the traffic in the last day, so the default range has data.
    const start = i % 5 === 0 ? now - r.between(60_000, 86_000_000) : r.between(from, now - 120_000);
    const late = start > from + (now - from) / 2;
    const trace = buildTrace(r, opts.userId, start, late ? "fd994c9" : "72afffc", late ? "5e1c9a02b7d1" : "a43f0d8e6c12");
    const { builder, task } = trace;
    traceIds.push(task.id);

    // The app rows the spans point at: a conversation, the task, its model and tool calls.
    const conv = await store.conversations.getOrCreateActive(task.channel, 6, new Date(start));
    await store.tasks.create({ id: task.id, conversationId: conv.id, channel: task.channel, mode: "ai", goal: task.goal, status: task.status, checkpoint: task.checkpoint });
    await store.tasks.finish(task.id, task.status as TerminalTaskStatus, "Seeded.", new Date(Date.parse(task.finishedAt!)));
    for (const row of trace.llmRows) {
      const tokens = row.span.tokens!;
      await store.llmCalls.append({ id: row.id, taskId: task.id, turn: row.turn, purpose: row.purpose, model: row.span.model ?? LEAD, inputTokens: tokens.input, outputTokens: tokens.output, cacheReadTokens: tokens.cacheRead, cacheWriteTokens: tokens.cacheWrite, durationMs: row.span.durationMs, stopReason: String(row.span.attrs.stopReason ?? "end_turn"), responseText: "Seeded reply." });
    }
    for (const row of trace.toolRows) {
      await store.toolCalls.append({ ...row, taskId: task.id, llmCallId: null });
    }
    await store.telemetry.write({ spans: builder.spans, payloads: builder.payloads, metrics: [] });
    const summary = summarize({
      traceId: task.id,
      spans: builder.spans,
      task,
      approvals: [],
      handoffs: [],
      outbox: [
        { id: "o", userId: opts.userId, taskId: task.id, conversationId: null, channel: task.channel, kind: "text", payload: { status: task.status }, status: "sent", attempts: 1, maxAttempts: 5, nextAttemptAt: task.finishedAt!, lastError: null, sentAt: new Date(trace.outboxSentAt).toISOString(), createdAt: task.finishedAt! },
      ],
      now,
    });
    await store.telemetry.upsertSummary(summary);
    spanCount += builder.spans.length;
  }

  // Per-minute metrics every half hour: store methods, free memory against the floor.
  const metrics: MetricPoint[] = [];
  for (let minute = Math.floor(from / 60_000) * 60_000; minute < now; minute += 30 * 60_000) {
    for (const [method, mean] of [["tasks.get", 2.1], ["toolCalls.append", 3.4], ["llmCalls.append", 2.9], ["transaction", 9.5], ["retrievalLogs.append", 4.2], ["settings.get", 1.1]] as const) {
      const count = r.between(5, 80);
      metrics.push({ name: `store.${method}`, minute, value: count * mean * (0.6 + r.next()), count });
    }
    metrics.push({ name: "memory.free_mb", minute, value: r.between(900, 3_600) * 4, count: 4 });
    metrics.push({ name: "memory.floor_mb", minute, value: 400, count: 1 });
  }
  metrics.push({ name: "monitor.started", minute: Math.floor(from / 60_000) * 60_000, value: 1, count: 1 });
  metrics.push({ name: "monitor.started", minute: Math.floor((now - 86_400_000) / 60_000) * 60_000, value: 1, count: 1 });
  metrics.push({ name: "telemetry.cleanup.spans", minute: Math.floor((now - 3_600_000) / 60_000) * 60_000, value: 0, count: 1 });
  await store.telemetry.write({ spans: [], payloads: [], metrics });
  return { traces: opts.traces, spans: spanCount, traceIds };
}

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (!line || line.startsWith("#") || eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    if (process.env[key] === undefined) process.env[key] = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
  }
}

async function main(): Promise<void> {
  const schema = arg("schema");
  if (!schema || !/^[a-z_][a-z0-9_]*$/.test(schema) || schema === "public") {
    console.error("Usage: npm run seed:monitor -- --schema <name, not public> [--traces 300] [--days 7] [--seed 7]");
    process.exitCode = 1;
    return;
  }
  loadDotEnv(path.join(APP_ROOT, ".env"));
  const url = process.env.SEED_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!url) {
    console.error("SEED_DATABASE_URL or DATABASE_URL is required.");
    process.exitCode = 1;
    return;
  }
  const admin = new Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await admin.end();
  // An admin tool: the superuser connection, writing the owner's harness.
  const stores = createPgStores({ connectionString: url, options: `-c search_path=${schema}`, appRole: false });
  try {
    await runMigrations(stores.allPool);
    const userId = await ownerUserId(stores.allPool);
    const out = await seedMonitor(stores.forUser(userId), { traces: Number(arg("traces", "300")), days: Number(arg("days", "7")), seed: Number(arg("seed", "7")), userId });
    console.log(`Seeded ${out.traces} traces (${out.spans} spans) into schema ${schema}.`);
  } finally {
    await stores.close();
  }
}

const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(`seed-monitor failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
