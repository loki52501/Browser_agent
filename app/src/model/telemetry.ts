/**
 * CATScan telemetry shapes. CATS = Channel -> AI -> Tools -> Store. One trace per owner request
 * (its id is the task id; a message that starts no task gets its own id). A span is one timed
 * piece of work with a parent. Field names follow OpenTelemetry where one exists.
 */
import type { Channel, UserId } from "./types";

/** The CATS layer a span's own time is charged to. `owner` = waiting for the owner; `runner` = glue. */
export type SpanLayer = "channel" | "ai" | "tools" | "store" | "owner" | "runner";

/** Every span kind, with the layer its self time counts under. One table, read everywhere. */
export const SPAN_KINDS = {
  "channel.in": "channel",
  "channel.out": "channel",
  "channel.edge": "channel",
  call: "channel",
  task: "runner",
  turn: "runner",
  llm: "ai",
  tool: "tools",
  script: "tools",
  helper: "tools",
  "seek.move": "tools",
  gate: "tools",
  engine: "tools",
  web: "tools",
  wait: "owner",
} as const satisfies Record<string, SpanLayer>;

export type SpanKind = keyof typeof SPAN_KINDS;

export type SpanStatus = "ok" | "error" | "blocked" | "timeout" | "stalled" | "cancelled" | "unknown";

/** Who did the work: the lead, a helper ("helper-2"), or the system (channels, outbox, memory). */
export type AgentName = "lead" | `helper-${number}` | "system";

/** Calls made after the answer went out (episode, learner) are costed apart. */
export type SpanPhase = "answer" | "after_answer";

/** Why a model call was made; one per call site. Unknown JSON calls fall back to their schema name. */
export type LlmPurposeTag =
  | "loop"
  | "completion_check"
  | "helper.turn"
  | "seek.move"
  | "compose.entities"
  | "compose.write"
  | "compose.check"
  | "scope"
  | "episode.task"
  | "episode.conversation"
  | "learning"
  | "safety_check";

/** Token counts of one model call (OpenTelemetry gen_ai.usage.*). */
export interface SpanTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The app row a span mirrors, so payloads already stored are referenced, never copied. */
export type SpanRef =
  | { table: "llm_calls" | "tool_calls" | "messages" | "outbox" | "calls" | "approvals" | "handoffs"; id: string }
  | null;

/** One finished span, as stored in `trace_spans`. */
export interface SpanRecord {
  spanId: string;
  traceId: string;
  /** Whose work the span is part of; null for the app's own (an outbox poll, a startup check). */
  userId: UserId | null;
  parentSpanId: string | null;
  kind: SpanKind;
  layer: SpanLayer;
  /** Short label: tool name, purpose, channel, command. */
  name: string;
  agent: AgentName;
  phase: SpanPhase;
  status: SpanStatus;
  error: string | null;
  startedAt: number; // epoch ms
  durationMs: number;
  /** Duration minus the union of its children's intervals. Layer totals are sums of this. */
  selfMs: number;
  model: string | null;
  providerId: string | null;
  tokens: SpanTokens | null;
  costUsd: number | null;
  /** Hostname the span worked on (tools, engine, gate). */
  site: string | null;
  ref: SpanRef;
  /** Everything else, small: routing result, rule, outcome, attempt, counts. */
  attrs: Record<string, unknown>;
  hasPayload: boolean;
}

/** The large part of a span (prompt and reply, helper tool input and result), scrubbed and capped. */
export interface SpanPayload {
  spanId: string;
  traceId: string;
  input: unknown;
  output: unknown;
  /** Real size before the 256 KB cap, per side. */
  inputBytes: number;
  outputBytes: number;
}

/** Milliseconds per layer. */
export type LayerTimes = Record<SpanLayer, number>;

/** One row per trace, written when the task ends (and rewritten if it resumes). */
export interface TraceSummary {
  traceId: string;
  userId: UserId | null;
  taskId: string | null;
  channel: Channel | null;
  goal: string;
  status: string;
  startedAt: number;
  endedAt: number | null;
  /** What the owner waited, first inbound to last delivery. */
  wallMs: number;
  /** Sum of self time over all spans (larger than wall when helpers run side by side). */
  workMs: number;
  queueMs: number;
  firstUpdateMs: number | null;
  answerMs: number | null;
  ownerWaitMs: number;
  layerMs: LayerTimes;
  llmCalls: number;
  toolCalls: number;
  toolErrors: number;
  tokens: SpanTokens;
  costUsd: number;
  afterAnswerCostUsd: number;
  turns: number;
  helpers: number;
  scripts: number;
  gateBlocks: number;
  approvals: number;
  handoffs: number;
  codeVersion: string;
  /** Hash of the model-per-role settings the trace ran with; `settings` holds them. */
  settingsHash: string;
  settings: Record<string, unknown>;
}

/** Per-minute gauge or counter, stored in `monitor_metrics`. */
export interface MetricPoint {
  name: string;
  minute: number; // epoch ms, floored to the minute
  value: number;
  count: number;
}
