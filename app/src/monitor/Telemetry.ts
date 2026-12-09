/**
 * What the runner calls to record CATScan spans. A span is opened around a piece of work and
 * recorded when the work settles; its parent, trace and agent come from the async context, so
 * call sites pass no ids. Nothing here can throw into the task, and nothing here is read back
 * by the runner to make a decision. With MONITOR=off the runner gets NOOP_TELEMETRY.
 */
import type { UserId } from "../model/accounts";
import type { AgentName, SpanKind, SpanPhase, SpanRef, SpanStatus, SpanTokens } from "../model/telemetry";

export type Attrs = Record<string, unknown>;

export interface SpanStart {
  kind: SpanKind;
  name: string;
  attrs?: Attrs;
  /** Who does the work, for this span and everything under it ("helper-2"). Default: inherited. */
  agent?: AgentName;
  /** Calls after the answer went out (episode, learner) are costed apart. Default: inherited. */
  phase?: SpanPhase;
  site?: string | null;
  ref?: SpanRef;
  model?: string | null;
  /** Opens the span at the root of this trace, whatever runs around it (timers, background work). */
  traceId?: string;
  /** Shorter spans are counted, not stored (browser commands under 25 ms). */
  minMs?: number;
  /** Outside any trace the span is counted, not stored (the panel's live picture polling the browser). */
  inTraceOnly?: boolean;
}

/** Columns a span can fill in once the work has told it (the model that answered, its tokens). */
export interface SpanFields {
  name?: string;
  model?: string | null;
  providerId?: string | null;
  tokens?: SpanTokens | null;
  site?: string | null;
  ref?: SpanRef;
}

/** The large part of a span. `shared` parts (a system prompt, a tool list) are stored once by hash. */
export interface SpanPayloadInput {
  input?: unknown;
  output?: unknown;
  shared?: Record<string, unknown>;
}

export interface ActiveSpan {
  readonly spanId: string;
  /** Merged into the span's attrs. */
  set(attrs: Attrs): void;
  update(fields: SpanFields): void;
  /** Default "ok"; a throwing fn makes it "error". */
  status(status: SpanStatus, error?: string | null): void;
  /** Scrubbed (images to references, link tokens and keys removed) and capped before it is stored. */
  payload(payload: SpanPayloadInput): void;
}

export interface TraceStart {
  /** The task id. */
  traceId: string;
  /** The task's goal. */
  name: string;
  attrs?: Attrs;
}

/** A span whose work is already over, recorded with its own times (a phone call from its end report). */
export interface CompletedSpan extends Omit<SpanStart, "minMs" | "inTraceOnly"> {
  startedAt: number;
  endedAt: number;
  status?: SpanStatus;
  error?: string | null;
}

export interface Telemetry {
  /** Runs `fn` as a task: a new trace root, whatever context was around it. */
  trace<T>(start: TraceStart, fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` inside a new span; `fn` is called at once (before this returns). Errors pass through. */
  span<T>(start: SpanStart, fn: (span: ActiveSpan) => Promise<T>): Promise<T>;
  record(span: CompletedSpan): void;
  /** The current trace is this task's (routing has just named it): its spans are recorded there. */
  joinTrace(traceId: string): void;
  /** Runs `fn` with spans tagged with this phase. */
  phase<T>(phase: SpanPhase, fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` at the root of this task's trace (work started before or beside the task's own run). */
  inTrace<T>(traceId: string, fn: () => Promise<T>): Promise<T>;
  /** A marker on the current span. */
  event(name: string, attrs?: Attrs): void;
  /** Adds to a per-minute counter. */
  count(key: string, by?: number): void;
  /** The same telemetry, with every trace it starts recorded as this user's work. */
  forUser(userId: UserId): Telemetry;
}

const NOOP_SPAN: ActiveSpan = {
  spanId: "",
  set: () => undefined,
  update: () => undefined,
  status: () => undefined,
  payload: () => undefined,
};

export const NOOP_TELEMETRY: Telemetry = {
  trace: (_start, fn) => fn(),
  span: (_start, fn) => fn(NOOP_SPAN),
  record: () => undefined,
  joinTrace: () => undefined,
  phase: (_phase, fn) => fn(),
  inTrace: (_traceId, fn) => fn(),
  event: () => undefined,
  count: () => undefined,
  forUser: () => NOOP_TELEMETRY,
};
