/**
 * Sends every finished CATScan span to TraceRoot (https://traceroot.ai), where detectors read
 * whole traces and group what they find into signals. A span goes out as an OpenTelemetry span
 * with the attribute names TraceRoot's own SDK writes: its kind (agent, model call, tool), its
 * input and output, the model, tokens and cost, and the rest as metadata. Trace and span ids are
 * CATScan's own, so a trace there is the task here.
 *
 * Off unless TRACEROOT_API_KEY is set. Payloads follow MONITOR_PAYLOADS (they arrive here
 * already scrubbed, or absent). Spans are sent in batches off the task's path; a failed batch
 * is dropped and counted. Nothing here throws to its caller.
 */
import { createHash } from "node:crypto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { SpanKind, SpanRecord, TraceSummary } from "../../model/telemetry";
import type { MetricBuffer } from "../metrics";
import type { PayloadMode, PendingPayload } from "../tracer";
import type { ResolvedSpan, SpanResolver } from "./refs";

export interface TraceRootConfig {
  apiKey: string;
  /** The API origin, no path. */
  hostUrl: string;
  environment: string | null;
  /** "owner/name" on GitHub, for TraceRoot's root-cause analysis. Sent only when set. */
  gitRepo: string | null;
}

/** TRACEROOT_API_KEY turns it on; TRACEROOT_ENABLED=false turns it off again. */
export function tracerootConfig(env: Record<string, string | undefined>): TraceRootConfig | null {
  const apiKey = env.TRACEROOT_API_KEY?.trim();
  if (!apiKey || env.TRACEROOT_ENABLED?.trim().toLowerCase() === "false") return null;
  return {
    apiKey,
    hostUrl: (env.TRACEROOT_HOST_URL?.trim() || "https://app.traceroot.ai").replace(/\/+$/, ""),
    environment: env.TRACEROOT_ENVIRONMENT?.trim() || null,
    gitRepo: env.TRACEROOT_GIT_REPO?.trim() || null,
  };
}

type AttrValue = string | number | boolean | string[];
type HrTime = [number, number];

/** The fields of an OpenTelemetry ReadableSpan the OTLP serializer reads. */
export interface OtelSpan {
  name: string;
  kind: number;
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  parentSpanContext?: { traceId: string; spanId: string; traceFlags: number };
  startTime: HrTime;
  endTime: HrTime;
  duration: HrTime;
  status: { code: number; message?: string };
  attributes: Record<string, AttrValue>;
  links: never[];
  events: Array<{ name: string; time: HrTime; attributes: Record<string, AttrValue> }>;
  ended: true;
  resource: { attributes: Record<string, AttrValue> };
  instrumentationScope: { name: string; version?: string };
  droppedAttributesCount: 0;
  droppedEventsCount: 0;
  droppedLinksCount: 0;
}

/** Each side of a span's input and output is cut here: a detector reads the trace with a model. */
export const TRACEROOT_SIDE_CAP = 128 * 1024;

const STATUS_UNSET = 0;
const STATUS_ERROR = 2;
const KIND_INTERNAL = 0;
const KIND_CLIENT = 2;
const SAMPLED = 1;

/** TraceRoot's span type and the OpenInference kind it is stored under. */
const TYPES: Record<SpanKind, { type: "agent" | "llm" | "tool" | "span"; oi: "AGENT" | "LLM" | "TOOL" | "CHAIN" }> = {
  task: { type: "agent", oi: "AGENT" },
  helper: { type: "agent", oi: "AGENT" },
  llm: { type: "llm", oi: "LLM" },
  tool: { type: "tool", oi: "TOOL" },
  script: { type: "tool", oi: "TOOL" },
  "seek.move": { type: "tool", oi: "TOOL" },
  gate: { type: "tool", oi: "TOOL" },
  engine: { type: "tool", oi: "TOOL" },
  web: { type: "tool", oi: "TOOL" },
  turn: { type: "span", oi: "CHAIN" },
  wait: { type: "span", oi: "CHAIN" },
  call: { type: "span", oi: "CHAIN" },
  "channel.in": { type: "span", oi: "CHAIN" },
  "channel.out": { type: "span", oi: "CHAIN" },
  "channel.edge": { type: "span", oi: "CHAIN" },
};

/** Attrs that go out as input, output or events, or are too large for metadata. */
const NOT_METADATA = new Set(["action", "result", "events", "settings"]);

function hex(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** A task id (a UUID) is already 32 hex digits; any other id is hashed to that length. */
export function otelTraceId(traceId: string): string {
  const plain = traceId.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(plain) && !/^0+$/.test(plain) ? plain : hex(traceId, 32);
}

export function otelSpanId(spanId: string): string {
  return hex(spanId, 16);
}

function hrTime(ms: number): HrTime {
  const whole = Math.floor(ms);
  return [Math.floor(whole / 1000), (whole % 1000) * 1_000_000 + Math.round((ms - whole) * 1_000_000)];
}

function capped(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  } catch {
    return null;
  }
  if (!text) return null;
  return text.length > TRACEROOT_SIDE_CAP ? `${text.slice(0, TRACEROOT_SIDE_CAP)}… [cut, ${text.length} characters]` : text;
}

/** What the span worked on and what came of it, from its payload or (browser commands) its attrs. */
function inputOutput(span: SpanRecord, payload: PendingPayload | null, resolved: ResolvedSpan | null): { input: unknown; output: unknown } {
  if (resolved && (resolved.input !== undefined || resolved.output !== undefined)) return { input: resolved.input, output: resolved.output };
  if (payload) {
    const system = payload.shared?.system;
    const tools = payload.shared?.tools;
    const toolNames = Array.isArray(tools) ? tools.map((t) => (t as { name?: unknown }).name).filter((n) => typeof n === "string") : [];
    const input =
      system === undefined && toolNames.length === 0
        ? payload.input
        : { ...(system === undefined ? {} : { system }), ...(toolNames.length ? { tools: toolNames } : {}), ...(payload.input && typeof payload.input === "object" ? payload.input : { input: payload.input }) };
    return { input, output: payload.output };
  }
  if (span.kind === "task") return { input: span.name, output: undefined };
  return { input: span.attrs.action, output: span.attrs.result };
}

function spanName(span: SpanRecord): string {
  if (span.kind === "task") return span.name.length > 120 ? `${span.name.slice(0, 120)}…` : span.name;
  if (span.kind === "engine") return `browser.${span.name}`;
  if (span.kind === "web") return `web.${span.name}`;
  if (span.kind === "turn" || span.kind === "seek.move") return span.name;
  return `${span.kind} ${span.name}`;
}

export interface OtelSpanContext {
  resource: OtelSpan["resource"];
  environment: string | null;
  gitRepo: string | null;
  /** Names from the trace's root down to this span, when every ancestor is known. */
  path?: { names: string[]; ids: string[] } | null;
  /** What the app row behind the span says (a tool call's arguments and result, the task's outcome). */
  resolved?: ResolvedSpan | null;
  /** The trace's totals, for its root span. */
  summary?: TraceSummary | null;
}

/** One CATScan span as the OpenTelemetry span TraceRoot ingests. */
export function toOtelSpan(span: SpanRecord, payload: PendingPayload | null, ctx: OtelSpanContext): OtelSpan {
  const traceId = otelTraceId(span.traceId);
  const spanId = otelSpanId(span.spanId);
  const { type, oi } = TYPES[span.kind] ?? { type: "span", oi: "CHAIN" };
  const name = spanName(span);
  const attributes: Record<string, AttrValue> = {
    "openinference.span.kind": oi,
    "traceroot.span.type": type,
    "catscan.kind": span.kind,
    "catscan.layer": span.layer,
    "catscan.agent": span.agent,
    "catscan.phase": span.phase,
    "catscan.status": span.status,
    "catscan.trace_id": span.traceId,
    "catscan.span_id": span.spanId,
  };
  if (type === "tool") attributes["tool.name"] = span.kind === "engine" || span.kind === "web" ? name : span.name;
  if (type === "agent") attributes["agent.name"] = span.agent;
  if (span.userId !== null) attributes["user.id"] = String(span.userId);
  if (span.site) attributes["catscan.site"] = span.site;
  if (ctx.environment) {
    attributes["deployment.environment"] = ctx.environment;
    attributes["traceroot.environment"] = ctx.environment;
  }
  if (ctx.gitRepo) attributes["traceroot.git.repo"] = ctx.gitRepo;
  if (ctx.path) {
    attributes["traceroot.span.path"] = [...ctx.path.names, name];
    attributes["traceroot.span.ids_path"] = ctx.path.ids;
  }

  const io = inputOutput(span, payload, ctx.resolved ?? null);
  const input = capped(io.input);
  const output = capped(io.output);
  if (input !== null) attributes["input.value"] = input;
  if (output !== null) attributes["output.value"] = output;

  if (span.model) {
    attributes["llm.model_name"] = span.model;
    attributes["traceroot.llm.model"] = span.model;
  }
  if (span.tokens) {
    const { input: net, output: out, cacheRead, cacheWrite } = span.tokens;
    const prompt = net + cacheRead + cacheWrite;
    if (prompt > 0) attributes["llm.token_count.prompt"] = prompt;
    if (out > 0) attributes["llm.token_count.completion"] = out;
    if (prompt + out > 0) attributes["llm.token_count.total"] = prompt + out;
    if (cacheRead > 0) attributes["llm.token_count.prompt_details.cache_read"] = cacheRead;
    if (cacheWrite > 0) attributes["llm.token_count.prompt_details.cache_write"] = cacheWrite;
  }
  if (span.costUsd !== null) attributes["llm.cost.total"] = span.costUsd;

  const metadata: Record<string, unknown> = { selfMs: span.selfMs };
  for (const [key, value] of Object.entries(span.attrs)) if (!NOT_METADATA.has(key) && value !== null && value !== undefined) metadata[key] = value;
  if (span.providerId) metadata.providerId = span.providerId;
  if (span.ref) metadata.ref = span.ref;
  if (span.error) metadata.error = span.error;
  if (ctx.resolved?.metadata) Object.assign(metadata, ctx.resolved.metadata);
  const metadataJson = capped(metadata);
  if (metadataJson !== null) attributes["traceroot.span.metadata"] = metadataJson;
  if (span.kind === "task") {
    const codeVersion = typeof span.attrs.codeVersion === "string" ? span.attrs.codeVersion : null;
    if (ctx.gitRepo && codeVersion && codeVersion !== "unknown") attributes["traceroot.git.ref"] = codeVersion;
    const settingsHash = typeof span.attrs.settingsHash === "string" ? span.attrs.settingsHash : null;
    const sum = ctx.summary;
    const totals = sum
      ? {
          status: sum.status,
          ...(sum.channel ? { channel: sum.channel } : {}),
          wallMs: sum.wallMs,
          workMs: sum.workMs,
          queueMs: sum.queueMs,
          ownerWaitMs: sum.ownerWaitMs,
          ...(sum.firstUpdateMs === null ? {} : { firstUpdateMs: sum.firstUpdateMs }),
          ...(sum.answerMs === null ? {} : { answerMs: sum.answerMs }),
          layerMs: sum.layerMs,
          llmCalls: sum.llmCalls,
          toolCalls: sum.toolCalls,
          toolErrors: sum.toolErrors,
          turns: sum.turns,
          helpers: sum.helpers,
          scripts: sum.scripts,
          gateBlocks: sum.gateBlocks,
          approvals: sum.approvals,
          handoffs: sum.handoffs,
          costUsd: sum.costUsd,
          afterAnswerCostUsd: sum.afterAnswerCostUsd,
        }
      : {};
    const taskStatus = sum?.status ?? (typeof ctx.resolved?.metadata?.taskStatus === "string" ? ctx.resolved.metadata.taskStatus : null);
    if (taskStatus) attributes["catscan.task_status"] = taskStatus;
    const channel = sum?.channel ?? (typeof ctx.resolved?.metadata?.channel === "string" ? ctx.resolved.metadata.channel : null);
    attributes["traceroot.trace.tags"] = JSON.stringify([...(taskStatus ? [`status:${taskStatus}`] : []), ...(channel ? [`channel:${channel}`] : [])]);
    attributes["traceroot.trace.metadata"] = JSON.stringify({ taskId: span.traceId, ...(codeVersion ? { codeVersion } : {}), ...(settingsHash ? { settingsHash } : {}), ...totals });
  }

  const rawEvents = Array.isArray(span.attrs.events) ? (span.attrs.events as Array<Record<string, unknown>>) : [];
  const events = rawEvents.map((e) => {
    const eventAttrs: Record<string, AttrValue> = {};
    for (const [key, value] of Object.entries(e)) {
      if (key === "name" || key === "at" || value === null || value === undefined) continue;
      eventAttrs[key] = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : (capped(value) ?? "");
    }
    return { name: String(e.name ?? "event"), time: hrTime(typeof e.at === "number" ? e.at : span.startedAt), attributes: eventAttrs };
  });

  const failed = span.status === "error" || span.status === "timeout" || span.status === "stalled";
  const context = { traceId, spanId, traceFlags: SAMPLED };
  return {
    name,
    kind: span.kind === "llm" || span.kind === "web" ? KIND_CLIENT : KIND_INTERNAL,
    spanContext: () => context,
    ...(span.parentSpanId ? { parentSpanContext: { traceId, spanId: otelSpanId(span.parentSpanId), traceFlags: SAMPLED } } : {}),
    startTime: hrTime(span.startedAt),
    endTime: hrTime(span.startedAt + span.durationMs),
    duration: hrTime(span.durationMs),
    status: failed ? { code: STATUS_ERROR, message: span.error ?? span.status } : { code: STATUS_UNSET },
    attributes,
    links: [],
    events,
    ended: true,
    resource: ctx.resource,
    instrumentationScope: { name: "catscan" },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

export interface TraceRootExporterOptions {
  config: TraceRootConfig;
  metrics: MetricBuffer;
  /** Sends one batch; rejects when it was not accepted. Default: OTLP protobuf to TraceRoot. */
  send?(spans: OtelSpan[]): Promise<void>;
  /** Reads the app row a span points at. Absent: spans go out with what they carry. */
  resolve?: SpanResolver;
  /** full: input and output of resolved rows; summary: output only; off: neither. Default full. */
  payloads?: PayloadMode;
  /** How long a task's root span waits for the trace's totals before it goes without them. */
  holdRootMs?: number;
  flushMs?: number;
  batchSpans?: number;
  maxSpans?: number;
}

function otlpSend(config: TraceRootConfig): { send(spans: OtelSpan[]): Promise<void>; shutdown(): Promise<void> } {
  const exporter = new OTLPTraceExporter({
    url: `${config.hostUrl}/api/v1/public/traces`,
    headers: { Authorization: `Bearer ${config.apiKey}`, "x-traceroot-sdk-name": "catscan", "x-traceroot-sdk-version": "1" },
    compression: "gzip" as never,
    timeoutMillis: 30_000,
  });
  type Batch = Parameters<OTLPTraceExporter["export"]>[0];
  return {
    send: (spans) =>
      new Promise<void>((resolve, reject) => {
        exporter.export(spans as unknown as Batch, (result) => (result.code === 0 ? resolve() : reject(result.error ?? new Error("TraceRoot refused the batch"))));
      }),
    shutdown: () => exporter.shutdown(),
  };
}

interface OpenName {
  name: string;
  parentSpanId: string | null;
}

interface Pending {
  span: SpanRecord;
  payload: PendingPayload | null;
  path: { names: string[]; ids: string[] } | null;
  summary: TraceSummary | null;
}

interface HeldRoot {
  item: Pending;
  timer: ReturnType<typeof setTimeout>;
}

export class TraceRootExporter {
  private queue: Pending[] = [];
  /** Task roots waiting for their trace's totals, by trace id. */
  private readonly held = new Map<string, HeldRoot>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private warned = false;
  /** Spans still running, so a finished span can name its ancestors (TraceRoot names the trace from them). */
  private readonly open = new Map<string, OpenName>();
  private readonly resource: OtelSpan["resource"];
  private readonly send: (spans: OtelSpan[]) => Promise<void>;
  private readonly shutdownSender: () => Promise<void>;
  private readonly flushMs: number;
  private readonly batchSpans: number;
  private readonly maxSpans: number;
  private readonly holdRootMs: number;
  private readonly payloads: PayloadMode;

  constructor(private readonly opts: TraceRootExporterOptions) {
    this.resource = { attributes: { "service.name": "browser-agent" } };
    if (opts.send) {
      this.send = opts.send;
      this.shutdownSender = async () => undefined;
    } else {
      const sender = otlpSend(opts.config);
      this.send = sender.send;
      this.shutdownSender = sender.shutdown;
    }
    this.flushMs = opts.flushMs ?? 5_000;
    this.batchSpans = opts.batchSpans ?? 100;
    this.maxSpans = opts.maxSpans ?? 5_000;
    this.holdRootMs = opts.holdRootMs ?? 15_000;
    this.payloads = opts.payloads ?? "full";
  }

  get queued(): number {
    return this.queue.length;
  }

  /** A span has started. */
  started(span: SpanRecord): void {
    try {
      if (this.open.size > 20_000) this.open.clear();
      this.open.set(span.spanId, { name: spanName(span), parentSpanId: span.parentSpanId });
    } catch {
      // Monitoring never fails the task.
    }
  }

  /** A span has ended. */
  push(span: SpanRecord, payload: PendingPayload | null): void {
    try {
      this.open.delete(span.spanId);
      const item: Pending = { span, payload, path: this.pathTo(span), summary: null };
      if (span.kind === "task" && this.holdRootMs > 0) {
        this.release(span.traceId);
        const timer = setTimeout(() => this.release(span.traceId), this.holdRootMs);
        timer.unref?.();
        this.held.set(span.traceId, { item, timer });
        return;
      }
      this.enqueue(item);
    } catch {
      this.opts.metrics.add("traceroot.dropped_spans", 1, 1);
    }
  }

  /** A trace's totals are written: its root span, if it is still waiting, goes out with them. */
  summarized(summary: TraceSummary): void {
    try {
      const root = this.held.get(summary.traceId);
      if (!root) return;
      root.item.summary = summary;
      this.release(summary.traceId);
    } catch {
      // Monitoring never fails the task.
    }
  }

  private release(traceId: string): void {
    const root = this.held.get(traceId);
    if (!root) return;
    clearTimeout(root.timer);
    this.held.delete(traceId);
    this.enqueue(root.item);
  }

  private enqueue(item: Pending): void {
    this.queue.push(item);
    while (this.queue.length > this.maxSpans) {
      this.queue.shift();
      this.opts.metrics.add("traceroot.dropped_spans", 1, 1);
    }
    this.schedule(this.queue.length >= this.batchSpans ? 0 : this.flushMs);
  }

  private async resolved(span: SpanRecord): Promise<ResolvedSpan | null> {
    if (!this.opts.resolve || (span.kind !== "task" && !span.ref)) return null;
    try {
      const found = await this.opts.resolve(span);
      if (!found) return null;
      if (this.payloads === "off") return found.metadata ? { metadata: found.metadata } : null;
      if (this.payloads === "summary") return { ...found, input: undefined };
      return found;
    } catch {
      this.opts.metrics.add("traceroot.resolve_errors", 1, 1);
      return null;
    }
  }

  /** Sends everything queued now (and waits for a batch already on its way). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const traceId of [...this.held.keys()]) this.release(traceId);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.inflight) await this.inflight;
    while (this.queue.length > 0) {
      this.inflight = this.sendOne();
      await this.inflight;
      this.inflight = null;
    }
  }

  /** Flushes with a time limit (shutdown). */
  async stop(timeoutMs = 5_000): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      this.flush().then(() => this.shutdownSender()).catch(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
        timeout.unref?.();
      }),
    ]);
    if (timeout) clearTimeout(timeout);
  }

  private pathTo(span: SpanRecord): { names: string[]; ids: string[] } | null {
    const names: string[] = [];
    const ids: string[] = [];
    let parentId = span.parentSpanId;
    for (let depth = 0; parentId && depth < 64; depth++) {
      const parent = this.open.get(parentId);
      if (!parent) return null;
      names.unshift(parent.name);
      ids.unshift(otelSpanId(parentId));
      parentId = parent.parentSpanId;
    }
    return { names, ids };
  }

  private schedule(delayMs: number): void {
    if (this.inflight) return;
    if (this.timer && delayMs > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inflight = this.sendOne().finally(() => {
        this.inflight = null;
        if (this.queue.length > 0) this.schedule(this.queue.length >= this.batchSpans ? 0 : this.flushMs);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async sendOne(): Promise<void> {
    const items = this.queue.splice(0, this.batchSpans);
    if (items.length === 0) return;
    const { config } = this.opts;
    const batch: OtelSpan[] = [];
    for (const item of items) {
      try {
        const resolved = await this.resolved(item.span);
        batch.push(toOtelSpan(item.span, item.payload, { resource: this.resource, environment: config.environment, gitRepo: config.gitRepo, path: item.path, resolved, summary: item.summary }));
      } catch {
        this.opts.metrics.add("traceroot.dropped_spans", 1, 1);
      }
    }
    if (batch.length === 0) return;
    try {
      await this.send(batch);
      this.opts.metrics.add("traceroot.exported_spans", batch.length, 1);
    } catch (err) {
      this.opts.metrics.add("traceroot.export_errors", 1, 1);
      this.opts.metrics.add("traceroot.dropped_spans", batch.length, 1);
      if (!this.warned) {
        this.warned = true;
        console.warn(`[traceroot] a batch of ${batch.length} spans was not accepted: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}
