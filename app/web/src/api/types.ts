/**
 * The web app's view of the server contract. Every response shape comes from app/src as a type
 * only, so the screens and the server cannot drift apart.
 */
export type * from "../../../src/monitor/api";
export type { Channel } from "../../../src/model/types";
export type { AgentName, LlmPurposeTag, SpanKind, SpanLayer, SpanStatus, SPAN_KINDS } from "../../../src/model/telemetry";
export type {
  Effort,
  ModelCapabilities,
  ModelPricing,
  ModelRole,
  ProviderId,
  ProviderKind,
  ProviderModel,
} from "../../../src/model/providers";

import type {
  ChannelsResponse,
  ModelSettings,
  ModelsResponse,
  OverviewResponse,
  ProviderInput,
  ProviderTestResult,
  ProviderView,
  Range,
  RoleAssignment,
  AgentLimits,
  ScriptDetailResponse,
  ScriptsResponse,
  SpanDetailResponse,
  StoreResponse,
  SystemResponse,
  ToolsResponse,
  TraceDetailResponse,
  TracesResponse,
} from "../../../src/monitor/api";

/**
 * Query of GET /monitor/api/traces. `status`, `channel`, `q`, `codeVersion` and `groupBy` are in
 * the api.ts contract; the rest let every number on the other screens open its traces.
 */
export interface TraceQuery extends Range {
  status?: string;
  channel?: string;
  q?: string;
  codeVersion?: string;
  settingsHash?: string;
  groupBy?: "codeVersion" | "settingsHash";
  /** Traces with a span of this tool name. */
  tool?: string;
  /** Traces with a span on this hostname. */
  site?: string;
  /** Traces with a model call on this model id. */
  model?: string;
  /** Traces with a model call for this role (orchestrator, helper, ...). */
  role?: string;
  /** Traces with a gate decision of this kind: allowed, approval, refused. */
  gate?: string;
  /** "with" or "without" a run_script. */
  scripts?: "with" | "without";
  /** Traces with a span of this layer that failed. */
  errorsIn?: string;
  sort?: TraceSortKey;
  order?: "asc" | "desc";
  cursor?: string;
  limit?: number;
}

export type TraceSortKey = "startedAt" | "wallMs" | "answerMs" | "costUsd" | "turns" | "llmCalls" | "toolCalls" | "ownerWaitMs";

export interface ScriptQuery extends Range {
  outcome?: string;
  cursor?: string;
  limit?: number;
}

/** Everything the screens read. Two implementations: the seeded mock and the HTTP client. */
export interface Api {
  overview(range: Range): Promise<OverviewResponse>;
  traces(query: TraceQuery): Promise<TracesResponse>;
  trace(id: string): Promise<TraceDetailResponse>;
  span(id: string): Promise<SpanDetailResponse>;
  models(range: Range): Promise<ModelsResponse>;
  tools(range: Range): Promise<ToolsResponse>;
  scripts(query: ScriptQuery): Promise<ScriptsResponse>;
  script(spanId: string): Promise<ScriptDetailResponse>;
  channels(range: Range): Promise<ChannelsResponse>;
  store(range: Range): Promise<StoreResponse>;
  system(): Promise<SystemResponse>;
  settings: {
    get(): Promise<ModelSettings>;
    createProvider(input: ProviderInput): Promise<ProviderView>;
    updateProvider(id: string, input: ProviderInput): Promise<ProviderView>;
    deleteProvider(id: string): Promise<void>;
    testProvider(id: string, model: string): Promise<ProviderTestResult>;
    putRoles(roles: RoleAssignment[]): Promise<ModelSettings>;
    putLimits(limits: AgentLimits): Promise<ModelSettings>;
  };
}

/** A refused request: the message to show, and the form field it is about. */
export class ApiFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(message);
  }
}
