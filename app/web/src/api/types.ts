/**
 * The web app's view of the server contract. Every response shape comes from app/src as a type
 * only, so the screens and the server cannot drift apart.
 */
export type * from "../../../src/monitor/api";
export type { Channel, TaskMode } from "../../../src/model/types";
export type * from "../../../src/channels/panel/api";
export type * from "../../../src/accounts/securityApi";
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
  TraceQuery,
  TracesResponse,
} from "../../../src/monitor/api";
import type { AuditPageResponse, AuditQuery, SecuritySummaryResponse, SessionsResponse } from "../../../src/accounts/securityApi";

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
  security: {
    summary(query: Partial<Range> & { user?: string }): Promise<SecuritySummaryResponse>;
    audit(query: AuditQuery): Promise<AuditPageResponse>;
    sessions(user?: string): Promise<SessionsResponse>;
    revoke(sessionId: string): Promise<void>;
  };
  settings: {
    get(): Promise<ModelSettings>;
    createProvider(input: ProviderInput): Promise<ProviderView>;
    updateProvider(id: string, input: ProviderInput): Promise<ProviderView>;
    deleteProvider(id: string): Promise<void>;
    testProvider(id: string, model: string): Promise<ProviderTestResult>;
    putRoles(roles: RoleAssignment[]): Promise<ModelSettings>;
    putLimits(limits: AgentLimits): Promise<ModelSettings>;
    putTimeZone(timeZone: string): Promise<ModelSettings>;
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
