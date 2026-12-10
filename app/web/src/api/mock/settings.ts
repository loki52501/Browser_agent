/** An in-memory settings service that answers and refuses the way /settings/api does. */
import { roleRefusal } from "../../lib/domain";
import { ApiFailure } from "../types";
import type { AgentLimits, ModelRole, ModelSettings, ProviderId, ProviderInput, ProviderModel, ProviderTestResult, ProviderView, RoleAssignment } from "../types";

const caps = (vision: boolean, tools: boolean, jsonSchema: boolean, effort: boolean) => ({ vision, tools, jsonSchema, effort });
const price = (i: number | null, o: number | null, r: number | null, w: number | null) => ({ inputPerMTok: i, outputPerMTok: o, cacheReadPerMTok: r, cacheWritePerMTok: w });

const stamp = "2026-12-08T09:00:00.000Z";

function seed(): ModelSettings {
  const anthropic: ProviderView = {
    id: "anthropic" as ProviderId,
    name: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    headers: {},
    timeoutMs: 120_000,
    maxRetries: 2,
    enabled: true,
    builtin: true,
    hasKey: true,
    keyHint: "x7Qa",
    createdAt: stamp,
    updatedAt: stamp,
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 200_000, maxOutputTokens: 64_000, capabilities: caps(true, true, true, true), pricing: price(5, 25, 0.5, 6.25) },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", contextWindow: 200_000, maxOutputTokens: 64_000, capabilities: caps(true, true, true, true), pricing: price(3, 15, 0.3, 3.75) },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 200_000, maxOutputTokens: 32_000, capabilities: caps(true, true, true, false), pricing: price(1, 5, 0.1, 1.25) },
    ],
  };
  const openrouter: ProviderView = {
    id: "openrouter" as ProviderId,
    name: "OpenRouter",
    kind: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    headers: { "HTTP-Referer": "https://cats.local", "X-Title": "CATS" },
    timeoutMs: 90_000,
    maxRetries: 2,
    enabled: true,
    builtin: false,
    hasKey: true,
    keyHint: "9f2c",
    createdAt: "2026-12-08T08:12:00.000Z",
    updatedAt: "2026-12-08T08:12:00.000Z",
    models: [
      { id: "openai/gpt-5.1", label: "GPT-5.1", contextWindow: 400_000, maxOutputTokens: 128_000, capabilities: caps(true, true, true, true), pricing: price(1.25, 10, 0.125, null) },
      { id: "meta-llama/llama-4-maverick", label: "Llama 4 Maverick", contextWindow: 1_000_000, maxOutputTokens: 16_000, capabilities: caps(true, true, false, false), pricing: price(null, null, null, null) },
    ],
  };
  const ollama: ProviderView = {
    id: "ollama-local" as ProviderId,
    name: "Ollama on this server",
    kind: "openai_compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    headers: {},
    timeoutMs: 180_000,
    maxRetries: 0,
    enabled: true,
    builtin: false,
    hasKey: false,
    keyHint: null,
    createdAt: "2026-12-08T08:40:00.000Z",
    updatedAt: "2026-12-08T08:40:00.000Z",
    models: [{ id: "gemma3:27b", label: "Gemma 3 27B", contextWindow: 128_000, maxOutputTokens: 8_192, capabilities: caps(true, false, false, false), pricing: price(0, 0, 0, 0) }],
  };
  const role = (r: ModelRole, model: string, effort: RoleAssignment["effort"] = null): RoleAssignment => ({ role: r, providerId: "anthropic" as ProviderId, model, effort, maxTokens: null });
  return {
    providers: [anthropic, openrouter, ollama],
    roles: [role("orchestrator", "claude-opus-5-5", "high"), role("helper", "claude-haiku-5-5"), role("seek", "claude-haiku-5-5"), role("compose", "claude-haiku-5-5"), role("checker", "claude-haiku-5-5"), role("memory", "claude-haiku-5-5")],
    limits: { maxHelpers: 4, helperCeilingSeconds: 600, helperMaxTurns: 16, helperMaxRounds: 3, seekMaxMoves: 10 },
    timeZone: "America/New_York",
    updatedAt: stamp,
  };
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "provider";

function validate(input: ProviderInput): void {
  if (!input.name.trim()) throw new ApiFailure("Give the provider a name.", 400, "name");
  try {
    const u = new URL(input.baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    throw new ApiFailure("baseUrl: must be an http(s) URL", 400, "baseUrl");
  }
  const ids = new Set<string>();
  for (const m of input.models) {
    if (!m.id.trim()) throw new ApiFailure("Every model needs its API id.", 400, "models");
    if (ids.has(m.id)) throw new ApiFailure(`${m.id} is listed twice.`, 400, "models");
    ids.add(m.id);
  }
}

export function createMockSettings() {
  let state = seed();
  const now = () => new Date().toISOString();
  const findModel = (providerId: string, model: string): ProviderModel | undefined => state.providers.find((p) => p.id === providerId)?.models.find((m) => m.id === model);
  const view = (input: ProviderInput, base: ProviderView | null): ProviderView => {
    const key = input.apiKey;
    return {
      id: base?.id ?? (slug(input.name) as ProviderId),
      name: input.name.trim(),
      kind: input.kind,
      baseUrl: input.baseUrl.trim(),
      headers: input.headers ?? base?.headers ?? {},
      timeoutMs: input.timeoutMs ?? base?.timeoutMs ?? 60_000,
      maxRetries: input.maxRetries ?? base?.maxRetries ?? 2,
      enabled: input.enabled ?? base?.enabled ?? true,
      builtin: base?.builtin ?? false,
      models: input.models,
      hasKey: key === undefined ? (base?.hasKey ?? false) : key !== "",
      keyHint: key === undefined ? (base?.keyHint ?? null) : key === "" ? null : key.slice(-4),
      createdAt: base?.createdAt ?? now(),
      updatedAt: now(),
    };
  };
  const copy = <T>(v: T): T => structuredClone(v);
  return {
    get: async () => copy(state),
    createProvider: async (input: ProviderInput) => {
      validate(input);
      const p = view(input, null);
      if (state.providers.some((x) => x.id === p.id)) throw new ApiFailure(`A provider called ${p.name} already exists.`, 409, "name");
      state = { ...state, providers: [...state.providers, p], updatedAt: now() };
      return copy(p);
    },
    updateProvider: async (id: string, input: ProviderInput) => {
      const base = state.providers.find((p) => p.id === id);
      if (!base) throw new ApiFailure("No such provider.", 404);
      validate(input);
      if (base.builtin && input.baseUrl !== base.baseUrl) throw new ApiFailure("The built-in Anthropic provider keeps its base URL.", 400, "baseUrl");
      const p = view(input, base);
      for (const r of state.roles.filter((x) => x.providerId === id)) {
        const m = p.models.find((x) => x.id === r.model);
        if (!m) throw new ApiFailure(`The ${r.role} role uses ${r.model}; pick another model for it before removing this one.`, 409, "models");
        const why = roleRefusal(r.role, m);
        if (why) throw new ApiFailure(why, 400, "models");
      }
      state = { ...state, providers: state.providers.map((x) => (x.id === id ? p : x)), updatedAt: now() };
      return copy(p);
    },
    deleteProvider: async (id: string) => {
      const p = state.providers.find((x) => x.id === id);
      if (!p) throw new ApiFailure("No such provider.", 404);
      if (p.builtin) throw new ApiFailure("The built-in Anthropic provider can't be deleted.", 409);
      const using = state.roles.filter((r) => r.providerId === id).map((r) => r.role);
      if (using.length) throw new ApiFailure(`Still used by: ${using.join(", ")}. Move those roles to another model first.`, 409);
      state = { ...state, providers: state.providers.filter((x) => x.id !== id), updatedAt: now() };
    },
    testProvider: async (id: string, model: string): Promise<ProviderTestResult> => {
      const p = state.providers.find((x) => x.id === id);
      if (!p) throw new ApiFailure("No such provider.", 404);
      await new Promise((r) => setTimeout(r, 450));
      if (!p.hasKey && !p.baseUrl.includes("127.0.0.1")) return { ok: false, model, ms: 210, error: `HTTP 401: {"error":{"message":"No API key provided"}}`, reply: null };
      return { ok: true, model, ms: 380 + Math.round(Math.random() * 400), error: null, reply: "pong" };
    },
    putRoles: async (roles: RoleAssignment[]) => {
      roles.forEach((r, i) => {
        const m = findModel(r.providerId, r.model);
        if (!m) throw new ApiFailure(`${r.role}: ${r.model} is not a model of that provider.`, 400, `${i}.model`);
        const why = roleRefusal(r.role, m);
        if (why) throw new ApiFailure(`${r.role}: ${why}`, 400, `${i}.model`);
      });
      state = { ...state, roles: copy(roles), updatedAt: now() };
      return copy(state);
    },
    putLimits: async (limits: AgentLimits) => {
      if (limits.maxHelpers < 1 || limits.maxHelpers > 4) throw new ApiFailure("Helpers at once must be between 1 and 4.", 400, "maxHelpers");
      for (const [k, v] of Object.entries(limits)) if (!Number.isInteger(v) || v < 1) throw new ApiFailure("Every limit is a whole number of 1 or more.", 400, k);
      state = { ...state, limits: copy(limits), updatedAt: now() };
      return copy(state);
    },
    putTimeZone: async (timeZone: string) => {
      let canonical: string;
      try {
        canonical = new Intl.DateTimeFormat("en-US", { timeZone: timeZone.trim() }).resolvedOptions().timeZone;
      } catch {
        throw new ApiFailure("timeZone: is not a time zone Intl knows (use an IANA name such as America/New_York)", 400, "timeZone");
      }
      state = { ...state, timeZone: canonical, updatedAt: now() };
      return copy(state);
    },
  };
}
