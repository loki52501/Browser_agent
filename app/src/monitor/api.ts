/**
 * The CATScan read API under /monitor/api and the settings API under /settings/api: response
 * shapes only. The web app (app/web) imports these as types, so server and screens cannot drift.
 * Every list endpoint takes ?from=&to= (epoch ms) and pages with ?cursor=&limit=.
 */
import type { Channel } from "../model/types";
import type {
  AgentLimits,
  ModelSettings,
  ProviderInput,
  ProviderTestResult,
  ProviderView,
  RoleAssignment,
} from "../model/providers";
import type {
  LayerTimes,
  SpanPayload,
  SpanRecord,
  SpanTokens,
  TraceSummary,
} from "../model/telemetry";

export type { LayerTimes, SpanPayload, SpanRecord, SpanTokens, TraceSummary };
export type { AgentLimits, ModelSettings, ProviderInput, ProviderTestResult, ProviderView, RoleAssignment };

export interface Range {
  from: number;
  to: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** p50/p95/max in ms, plus a count. */
export interface Latency {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

/** One bucket of a time series. */
export interface Bucket {
  t: number;
  value: number;
}

export interface LayerCard {
  layer: "channel" | "ai" | "tools" | "store";
  calls: number;
  shareOfTime: number; // 0..1 of work time
  errors: number;
  latency: Latency;
  costUsd: number;
}

/** GET /monitor/api/overview */
export interface OverviewResponse {
  range: Range;
  requests: number;
  doneRate: number; // 0..1
  answer: Latency;
  firstUpdate: Latency;
  costUsd: number;
  costPerRequest: number;
  afterAnswerCostUsd: number;
  cacheHitRate: number; // cache read tokens / all input tokens
  layers: LayerCard[];
  layerMs: LayerTimes;
  ownerWaitMs: number;
  series: {
    answerP50: Bucket[];
    answerP95: Bucket[];
    costByRole: Array<{ role: string; buckets: Bucket[] }>;
    requests: Bucket[];
  };
  slowestTools: Array<{ name: string; p95: number; calls: number }>;
  costliestRoles: Array<{ role: string; costUsd: number; calls: number }>;
  blockingSites: Array<{ site: string; blocks: number; handoffs: number }>;
  live: { activeTraceId: string | null; queued: number };
}

/** The numeric fields of a trace summary the Traces list sorts by. */
export type TraceSortKey = "startedAt" | "wallMs" | "answerMs" | "costUsd" | "turns" | "llmCalls" | "toolCalls" | "ownerWaitMs";

/**
 * Query of GET /monitor/api/traces. Each filter narrows the list, so every number on the other
 * screens opens the traces behind it. A value outside a closed set (role, gate, scripts, errorsIn,
 * sort, order, groupBy) is refused with 400. `nextCursor` follows the sort: a null `answerMs`
 * sorts as -1, ties break on traceId.
 */
export interface TraceQuery extends Range {
  status?: string;
  channel?: string;
  /** Words in the goal, any case. */
  q?: string;
  codeVersion?: string;
  settingsHash?: string;
  groupBy?: "codeVersion" | "settingsHash";
  /** Traces with a tool span of this name; run_script also matches its script span. */
  tool?: string;
  /** Traces with a span on this hostname. */
  site?: string;
  /** Traces with a model call on this model id. */
  model?: string;
  /** Traces with a model call for this role (a ModelRole). With `model`, the same call has both. */
  role?: string;
  /** Traces with a gate decision of this kind: allowed, approval or refused. */
  gate?: string;
  /** "with" (scripts > 0) or "without" (scripts = 0) a run_script. */
  scripts?: "with" | "without";
  /** Traces with a failed span charged to this layer (a SpanLayer). */
  errorsIn?: string;
  /** Default startedAt, newest first. */
  sort?: TraceSortKey;
  order?: "asc" | "desc";
  cursor?: string;
  limit?: number;
}

/** GET /monitor/api/traces, with the TraceQuery above. `groups` when groupBy is set: of every matching trace. */
export type TracesResponse = Page<TraceSummary> & {
  groups?: Array<{ key: string; requests: number; answer: Latency; costPerRequest: number; doneRate: number }>;
};

/** GET /monitor/api/traces/:id */
export interface TraceDetailResponse {
  summary: TraceSummary;
  spans: SpanRecord[]; // sorted by startedAt; tree via parentSpanId
  live: boolean; // still running: more spans arrive on /monitor/api/live
}

/** GET /monitor/api/spans/:id  - the span, its payload (or the referenced app row), and a screenshot URL. */
export interface SpanDetailResponse {
  span: SpanRecord;
  payload: SpanPayload | null;
  /** Prompt/reply or tool input/result read from the referenced row when not copied. */
  referenced: { input: unknown; output: unknown } | null;
  screenshotUrl: string | null; // /monitor/api/screenshot?path=...
}

export interface ModelRow {
  role: string;
  providerId: string | null;
  model: string;
  calls: number;
  errors: number;
  tokens: SpanTokens;
  costUsd: number;
  latency: Latency;
  stopReasons: Record<string, number>;
  cacheHitRate: number;
}

/** GET /monitor/api/models */
export interface ModelsResponse {
  rows: ModelRow[];
  /** Input tokens by the lead's turn number: does context grow too fast? */
  inputByTurn: Array<{ turn: number; p50: number; p95: number }>;
  largest: SpanRecord[];
  slowest: SpanRecord[];
}

/** GET /monitor/api/tools */
export interface ToolsResponse {
  tools: Array<{ name: string; agent: "lead" | "helper"; calls: number; errors: number; latency: Latency; shareOfTime: number }>;
  gate: Array<{ rule: string; decision: "allowed" | "approval" | "refused"; count: number }>;
  approvals: { count: number; approved: number; denied: number; expired: number; wait: Latency };
  helpers: { count: number; byStatus: Record<string, number>; duration: Latency; turns: Latency; memoryRefused: number };
  seek: { count: number; found: number; notFound: number; moves: Latency };
  sites: Array<{ site: string; opens: number; open: Latency; read: Latency; botChecks: number; handoffs: number; blocks: number }>;
}

/** GET /monitor/api/tools/sites */
export type ToolSitesResponse = Pick<ToolsResponse, "sites">;

/** GET /monitor/api/gate: gate decisions by rule, and the approvals they asked for. */
export type GateResponse = Pick<ToolsResponse, "gate" | "approvals">;

/** GET /monitor/api/helpers: helpers by outcome, and seek. */
export type HelpersResponse = Pick<ToolsResponse, "helpers" | "seek">;

export interface ScriptRow {
  spanId: string;
  traceId: string;
  toolCallId: string | null;
  request: string; // the owner's goal
  purpose: string;
  code: string;
  lines: number;
  outcome: string; // ok | paused_for_approval | blocked | needs_handoff | cancelled | error | timeout | call_cap | memory
  durationMs: number;
  calls: number;
  primitives: Record<string, number>;
  startedAt: number;
}

/** GET /monitor/api/scripts?outcome= */
export type ScriptsResponse = Page<ScriptRow> & {
  outcomes: Record<string, number>;
  turnsWithScript: Latency;
  turnsWithoutScript: Latency;
};

/** GET /monitor/api/scripts/:spanId */
export interface ScriptDetailResponse {
  script: ScriptRow;
  calls: SpanRecord[]; // the child tool spans, in order
  returned: string | null;
  limits: { wallMs: number; maxCalls: number; usedMs: number; usedCalls: number };
}

/** GET /monitor/api/channels */
export interface ChannelsResponse {
  channels: Array<{
    channel: Channel;
    inbound: number;
    routing: Record<string, number>; // started_task, queued_task, injected_to_active, ...
    queue: Latency;
    firstUpdate: Latency;
    answer: Latency;
    outbound: number;
    failed: number;
    retries: number;
    delivery: Latency;
  }>;
  phone: { calls: number; answeredLive: number; callbacks: number; voicemail: number; toolRoundTrip: Latency };
  /** Sankey-like paths: in-channel -> routing -> out-channels. */
  paths: Array<{ from: Channel; routing: string; to: Channel[]; count: number }>;
}

/** GET /monitor/api/channels/paths */
export type ChannelPathsResponse = Pick<ChannelsResponse, "paths">;

/**
 * GET /monitor/api/export?what=traces|spans&format=csv|ndjson: one row per trace summary or span
 * of the range (CSV: nested values as JSON). GET /monitor/api/screenshot?path=: a screenshot file
 * from the screenshot folder, nothing outside it.
 */

/** GET /monitor/api/store */
export interface StoreResponse {
  methods: Array<{ method: string; calls: number; latency: Latency; totalMs: number }>;
  tables: Array<{ table: string; rows: number; bytes: number }>;
  memory: { episodes: number; skills: number; facts: number; retrievals: number; packedTokens: Latency; cacheHitRate: number };
  telemetry: { spans: number; payloads: number; bytes: number; oldest: number | null; lastCleanup: number | null };
}

/** GET /monitor/api/system */
export interface SystemResponse {
  codeVersion: string;
  startedAt: number;
  restarts: number;
  roles: RoleAssignment[];
  memory: { freeMb: Bucket[]; floorMb: number; helpersRefused: number };
  queues: { tasks: number; outbox: number; telemetry: number };
  droppedSpans: number;
  missingPrices: string[];
  monitor: { mode: "on" | "off"; payloads: "full" | "summary" | "off"; payloadDays: number; spanDays: number };
}

/** GET /monitor/api/live (SSE): one JSON object per `data:` line. */
export type LiveEvent =
  | { type: "span"; span: SpanRecord }
  | { type: "span-start"; spanId: string; traceId: string; parentSpanId: string | null; kind: SpanRecord["kind"]; name: string; agent: SpanRecord["agent"]; startedAt: number }
  | { type: "trace"; summary: TraceSummary }
  | { type: "helper"; traceId: string; agent: string; brief: string; status: string; step: string | null; screenshotUrl: string | null };

/**
 * Settings API, /settings/api:
 *   GET    /settings/api                 -> ModelSettings
 *   POST   /settings/api/providers       ProviderInput -> ProviderView
 *   PUT    /settings/api/providers/:id   ProviderInput -> ProviderView
 *   DELETE /settings/api/providers/:id   -> { ok: true }   (built-in refused, 409 when a role uses it)
 *   POST   /settings/api/providers/:id/test  { model } -> ProviderTestResult
 *   PUT    /settings/api/roles           RoleAssignment[] -> ModelSettings
 *   PUT    /settings/api/limits          AgentLimits -> ModelSettings
 *   PUT    /settings/api/timezone        { timeZone } -> ModelSettings   (IANA name, 400 when Intl does not know it)
 * Errors: { error: string, field?: string } with 400/404/409.
 */
export interface ApiError {
  error: string;
  field?: string;
}
