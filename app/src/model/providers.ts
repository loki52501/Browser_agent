/**
 * Model providers and the model each role uses. The owner adds providers on the settings page;
 * the API key is stored encrypted (AES-256-GCM with AUTH_ENCRYPTION_KEY) and never returned.
 */

/** Wire protocol of a provider. Most third parties speak one of these two. */
export type ProviderKind = "anthropic" | "openai_compatible";

export type ProviderId = string & { readonly __brand: "ProviderId" };

/** The built-in provider: Anthropic with ANTHROPIC_API_KEY from the environment. Cannot be deleted. */
export const BUILTIN_PROVIDER_ID = "anthropic" as ProviderId;

/** What a model can do, so the code adapts (no screenshots to a text-only model). */
export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  /** Structured JSON output (json_schema response format). Without it, JSON is asked for in the prompt. */
  jsonSchema: boolean;
  /** Sends the effort setting (Anthropic output_config.effort / OpenAI reasoning_effort). */
  effort: boolean;
}

/** USD per million tokens. Null when unknown: the call is then shown without cost. */
export interface ModelPricing {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
}

export interface ProviderModel {
  /** The id sent to the API, e.g. "claude-opus-5-5", "gpt-5.1", "llama-4-70b". */
  id: string;
  label: string;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  capabilities: ModelCapabilities;
  pricing: ModelPricing;
}

/** A provider as stored, minus the key. */
export interface ProviderConfig {
  id: ProviderId;
  name: string;
  kind: ProviderKind;
  /** e.g. https://api.openai.com/v1, https://openrouter.ai/api/v1, http://127.0.0.1:11434/v1 */
  baseUrl: string;
  /** Extra request headers (non-secret), e.g. OpenRouter's HTTP-Referer. */
  headers: Record<string, string>;
  timeoutMs: number;
  maxRetries: number;
  enabled: boolean;
  builtin: boolean;
  models: ProviderModel[];
  createdAt: string;
  updatedAt: string;
}

/** What the settings API returns for a provider: the key is never sent back. */
export interface ProviderView extends ProviderConfig {
  hasKey: boolean;
  /** Last 4 characters of the key, for recognition. */
  keyHint: string | null;
}

/** Create or update input. `apiKey` undefined = keep the stored key; "" = remove it. */
export interface ProviderInput {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  enabled?: boolean;
  models: ProviderModel[];
}

/** Agent roles whose model the owner chooses. */
export type ModelRole = "orchestrator" | "helper" | "seek" | "compose" | "checker" | "memory";

/** Which role a model call belongs to, by its purpose tag. One table, read by the router. */
export const ROLE_OF_PURPOSE: Record<string, ModelRole> = {
  loop: "orchestrator",
  scope: "orchestrator",
  "helper.turn": "helper",
  "seek.move": "seek",
  "compose.entities": "compose",
  "compose.write": "compose",
  "compose.check": "compose",
  completion_check: "checker",
  "episode.task": "memory",
  "episode.conversation": "memory",
  learning: "memory",
  safety_check: "memory",
};

export type Effort = "low" | "medium" | "high";

export interface RoleAssignment {
  role: ModelRole;
  providerId: ProviderId;
  model: string;
  /** Null = the call site's own effort. */
  effort: Effort | null;
  /** Null = the call site's own limit. */
  maxTokens: number | null;
}

/** Limits the owner can tune, read at run time. */
export interface AgentLimits {
  maxHelpers: number; // 1-4 at once
  helperBudgetSeconds: number;
  helperMaxTurns: number;
  helperMaxRounds: number;
  seekMaxMoves: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxHelpers: 4,
  helperBudgetSeconds: 180,
  helperMaxTurns: 16,
  helperMaxRounds: 3,
  seekMaxMoves: 10,
};

export interface ModelSettings {
  providers: ProviderView[];
  roles: RoleAssignment[];
  limits: AgentLimits;
  updatedAt: string;
}

/** Result of the "Test connection" button: one tiny call to the provider. */
export interface ProviderTestResult {
  ok: boolean;
  model: string;
  ms: number;
  error: string | null;
  reply: string | null;
}
