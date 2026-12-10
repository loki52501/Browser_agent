/**
 * The Telemetry the runner gets when monitoring is on. A span is one object built when the work
 * starts and handed to the sink (recorder and live hub) when it settles; no database call is
 * awaited on the task's path. Node's AsyncLocalStorage carries the current trace, span, agent and
 * phase through awaits.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { UserId } from "../model/accounts";
import { SPAN_KINDS, type AgentName, type SpanPhase, type SpanRecord, type SpanTokens } from "../model/telemetry";
import type { MetricBuffer } from "./metrics";
import { scrub } from "./scrub";
import type { ActiveSpan, Attrs, CompletedSpan, SpanPayloadInput, SpanStart, Telemetry, TraceStart } from "./Telemetry";

/** A trace id shared by the spans of one context. Provisional until routing names the task. */
interface TraceRef {
  id: string;
  provisional: boolean;
  /** Whose work the trace is: fixed when the trace starts, kept when routing renames it. */
  userId: UserId | null;
}

interface OpenSpan {
  rec: SpanRecord;
  trace: TraceRef;
  parent: OpenSpan | null;
  minMs: number;
  /** Intervals of recorded children, for self time. */
  children: Array<[number, number]>;
  storeMs: number;
  storeCalls: number;
  payload: SpanPayloadInput | null;
  events: Attrs[];
  ended: boolean;
}

interface Ctx {
  trace: TraceRef;
  span: OpenSpan | null;
  agent: AgentName;
  phase: SpanPhase;
}

/** A payload ready for the recorder: scrubbed, not yet serialized or capped. */
export interface PendingPayload {
  input: unknown;
  output: unknown;
  approxBytes: number;
  shared?: Record<string, unknown>;
}

export type PayloadMode = "full" | "summary" | "off";

export interface TracerOptions {
  sink(span: SpanRecord, payload: PendingPayload | null): void;
  metrics: MetricBuffer;
  /** USD for a model call, or null when the model has no price. */
  price?(model: string, tokens: SpanTokens): number | null;
  /** Attrs every trace root carries: code version and model settings, for before/after comparison. */
  stamp?(): Attrs;
  /** A span has started (the live feed shows what runs now). */
  onStart?(span: SpanRecord): void;
  /** A task root has ended: its totals can be written. */
  onRootEnd?(traceId: string): void;
  /** full: prompt and reply; summary: the reply or result only; off: none. */
  payloads?: PayloadMode;
  now?(): number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Length of the union of intervals, clipped to [lo, hi]. */
function unionLength(intervals: Array<[number, number]>, lo: number, hi: number): number {
  const clipped = intervals
    .map(([a, b]): [number, number] => [Math.max(a, lo), Math.min(b, hi)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const [a, b] of clipped) {
    if (a > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else {
      curEnd = Math.max(curEnd, b);
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

export class Tracer implements Telemetry {
  private readonly now: () => number;
  private readonly payloadMode: PayloadMode;

  constructor(
    private readonly opts: TracerOptions,
    private readonly als = new AsyncLocalStorage<Ctx>(),
    /** Traces this tracer starts are this user's; inside a trace, spans keep the trace's user. */
    private readonly user: UserId | null = null,
  ) {
    this.now = opts.now ?? Date.now;
    this.payloadMode = opts.payloads ?? "full";
  }

  forUser(userId: UserId): Tracer {
    return new Tracer(this.opts, this.als, userId);
  }

  private newTrace(id: string, provisional: boolean, ctx: Ctx | undefined): TraceRef {
    return { id, provisional, userId: this.user ?? ctx?.trace.userId ?? null };
  }

  trace<T>(start: TraceStart, fn: () => Promise<T>): Promise<T> {
    let stamp: Attrs = {};
    try {
      stamp = this.opts.stamp?.() ?? {};
    } catch {
      stamp = {};
    }
    return this.span(
      { kind: "task", name: start.name, traceId: start.traceId, agent: "lead", phase: "answer", attrs: { ...stamp, ...start.attrs } },
      () => fn(),
    );
  }

  span<T>(start: SpanStart, fn: (span: ActiveSpan) => Promise<T>): Promise<T> {
    let open: OpenSpan | null = null;
    try {
      open = this.open(start);
    } catch {
      open = null;
    }
    if (!open) return fn(this.handle(null));
    const span = open;
    const ctx: Ctx = { trace: span.trace, span, agent: span.rec.agent, phase: span.rec.phase };
    let result: Promise<T>;
    try {
      result = Promise.resolve(this.als.run(ctx, () => fn(this.handle(span))));
    } catch (err) {
      this.end(span, err, true);
      throw err;
    }
    return result.then(
      (value) => {
        this.end(span, undefined, false);
        return value;
      },
      (err: unknown) => {
        this.end(span, err, true);
        throw err;
      },
    );
  }

  record(done: CompletedSpan): void {
    try {
      const ctx = this.als.getStore();
      const trace = done.traceId ? this.newTrace(done.traceId, false, ctx) : (ctx?.trace ?? this.newTrace(randomUUID(), true, ctx));
      const parent = done.traceId ? null : (ctx?.span ?? null);
      const durationMs = Math.max(0, done.endedAt - done.startedAt);
      const rec = this.newRecord(done, trace, parent, done.agent ?? ctx?.agent ?? "system", done.phase ?? ctx?.phase ?? "answer", done.startedAt);
      rec.status = done.status ?? "ok";
      rec.error = done.error ?? null;
      rec.durationMs = durationMs;
      rec.selfMs = durationMs;
      if (parent && !parent.ended) parent.children.push([done.startedAt, done.endedAt]);
      this.opts.sink(rec, null);
    } catch {
      // Monitoring never fails the task.
    }
  }

  joinTrace(traceId: string): void {
    const ctx = this.als.getStore();
    if (ctx?.trace.provisional) {
      ctx.trace.id = traceId;
      ctx.trace.provisional = false;
    }
  }

  phase<T>(phase: SpanPhase, fn: () => Promise<T>): Promise<T> {
    const ctx = this.als.getStore();
    const next: Ctx = ctx ? { ...ctx, phase } : { trace: this.newTrace(randomUUID(), true, ctx), span: null, agent: "system", phase };
    return this.als.run(next, fn);
  }

  inTrace<T>(traceId: string, fn: () => Promise<T>): Promise<T> {
    const ctx = this.als.getStore();
    return this.als.run({ trace: this.newTrace(traceId, false, ctx), span: null, agent: ctx?.agent ?? "system", phase: ctx?.phase ?? "answer" }, fn);
  }

  event(name: string, attrs?: Attrs): void {
    try {
      this.als.getStore()?.span?.events.push({ name, at: this.now(), ...attrs });
    } catch {
      // Monitoring never fails the task.
    }
  }

  count(key: string, by = 1): void {
    try {
      this.opts.metrics.add(key, by, 1);
    } catch {
      // Monitoring never fails the task.
    }
  }

  /** Time of one store call, counted for its method; an outermost call is also charged to the span it ran in. */
  storeCall(method: string, ms: number, outermost: boolean): void {
    try {
      const span = this.als.getStore()?.span;
      if (outermost && span && !span.ended) {
        span.storeMs += ms;
        span.storeCalls += 1;
      }
      this.opts.metrics.add(`store.${method}`, ms, 1);
    } catch {
      // Monitoring never fails the task.
    }
  }

  private open(start: SpanStart): OpenSpan | null {
    const ctx = this.als.getStore();
    if (start.inTraceOnly && !ctx && !start.traceId) {
      this.opts.metrics.add(`${start.kind}.untraced.${start.name}`, 0, 1);
      return null;
    }
    const trace = start.traceId ? this.newTrace(start.traceId, false, ctx) : (ctx?.trace ?? this.newTrace(randomUUID(), true, ctx));
    // A channel's inbound span starts before routing knows the user; the user's runner claims the trace.
    if (this.user && trace.userId === null) trace.userId = this.user;
    const parent = start.traceId ? null : (ctx?.span ?? null);
    const rec = this.newRecord(start, trace, parent, start.agent ?? ctx?.agent ?? "system", start.phase ?? ctx?.phase ?? "answer", this.now());
    const span: OpenSpan = {
      rec,
      trace,
      parent,
      minMs: start.minMs ?? 0,
      children: [],
      storeMs: 0,
      storeCalls: 0,
      payload: null,
      events: [],
      ended: false,
    };
    if (span.minMs === 0) this.opts.onStart?.(rec);
    return span;
  }

  private newRecord(
    start: Omit<SpanStart, "minMs" | "inTraceOnly">,
    trace: TraceRef,
    parent: OpenSpan | null,
    agent: AgentName,
    phase: SpanPhase,
    startedAt: number,
  ): SpanRecord {
    return {
      spanId: randomUUID(),
      traceId: trace.id,
      userId: trace.userId,
      parentSpanId: parent?.rec.spanId ?? null,
      kind: start.kind,
      layer: SPAN_KINDS[start.kind],
      name: start.name,
      agent,
      phase,
      status: "ok",
      error: null,
      startedAt,
      durationMs: 0,
      selfMs: 0,
      model: start.model ?? null,
      providerId: null,
      tokens: null,
      costUsd: null,
      site: start.site ?? null,
      ref: start.ref ?? null,
      attrs: { ...start.attrs },
      hasPayload: false,
    };
  }

  private handle(span: OpenSpan | null): ActiveSpan {
    const rec = span?.rec;
    return {
      spanId: rec?.spanId ?? "",
      set: (attrs) => {
        if (rec) Object.assign(rec.attrs, attrs);
      },
      update: (fields) => {
        if (rec) Object.assign(rec, fields);
      },
      status: (status, error) => {
        if (!rec) return;
        rec.status = status;
        rec.error = error ?? null;
      },
      payload: (payload) => {
        if (span) span.payload = payload;
      },
    };
  }

  private end(span: OpenSpan, err: unknown, threw: boolean): void {
    try {
      span.ended = true;
      const rec = span.rec;
      const endedAt = this.now();
      rec.durationMs = Math.max(0, endedAt - rec.startedAt);
      if (threw) {
        rec.status = "error";
        rec.error = errorText(err);
      }
      if (rec.durationMs < span.minMs) {
        this.opts.metrics.add(`${rec.kind}.short.${rec.name}`, rec.durationMs, 1);
        return;
      }
      rec.traceId = span.trace.id;
      rec.userId = span.trace.userId;
      rec.selfMs = rec.durationMs - unionLength(span.children, rec.startedAt, endedAt);
      if (span.storeCalls > 0) Object.assign(rec.attrs, { storeMs: Math.round(span.storeMs * 10) / 10, storeCalls: span.storeCalls });
      if (span.events.length > 0) rec.attrs.events = span.events;
      if (rec.kind === "llm" && rec.model && rec.tokens && rec.costUsd === null) {
        rec.costUsd = this.opts.price?.(rec.model, rec.tokens) ?? null;
      }
      const parent = span.parent;
      if (parent && !parent.ended && parent.trace === span.trace) parent.children.push([rec.startedAt, endedAt]);
      const payload = this.pendingPayload(span.payload);
      rec.hasPayload = payload !== null;
      this.opts.sink(rec, payload);
      if (rec.kind === "task") this.opts.onRootEnd?.(rec.traceId);
    } catch {
      // Monitoring never fails the task.
    }
  }

  private pendingPayload(p: SpanPayloadInput | null): PendingPayload | null {
    if (!p || this.payloadMode === "off") return null;
    const input = this.payloadMode === "full" ? scrub(p.input) : { value: undefined, approxBytes: 0 };
    const output = scrub(p.output);
    return {
      input: input.value,
      output: output.value,
      approxBytes: input.approxBytes + output.approxBytes,
      ...(p.shared && this.payloadMode === "full" ? { shared: p.shared } : {}),
    };
  }
}
