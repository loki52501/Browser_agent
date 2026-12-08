/**
 * The settings page's model choices (plan §7.4): providers with their models, the model per
 * role, and limits. It keeps what is saved in memory and reloads it after every change, so the
 * next model call and the next helper run use it without a restart; with nothing saved every
 * call goes to the environment's model as before. API keys are stored encrypted with
 * AUTH_ENCRYPTION_KEY, decrypted only to make calls, and never returned or logged.
 */
import { AnthropicLlm } from "../../adapters/llm/anthropic";
import type { LlmAdapter, LlmJsonRequest } from "../../adapters/llm/Llm";
import { OpenAiCompatLlm } from "../../adapters/llm/openaiCompat";
import { decryptSecret, encryptSecret } from "../../auth/crypto";
import {
  BUILTIN_PROVIDER_ID,
  DEFAULT_AGENT_LIMITS,
  ROLE_OF_PURPOSE,
  ROLES_NEEDING_TOOLS,
  type AgentLimits,
  type ModelPricing,
  type ModelRole,
  type ModelSettings,
  type ProviderId,
  type ProviderInput,
  type ProviderModel,
  type ProviderTestResult,
  type ProviderView,
  type RoleAssignment,
} from "../../model/providers";
import type { SaveProviderInput, Store, StoredModelSettings, StoredProvider } from "../../model/store/Store";
import { SettingsError } from "./parse";
import type { LlmRoute, LlmRouter } from "./routingLlm";

export interface ModelSettingsDeps {
  store: Store;
  encryptionKey: string;
  /** The built-in Anthropic provider: the app's adapter on ANTHROPIC_API_KEY, and its models from the environment. */
  builtin: { llm: LlmAdapter; apiKey: string | null; models: readonly string[] };
  /** The owner's zone until one is saved (OWNER_TIMEZONE). Default UTC. */
  defaultTimeZone?: string;
  log?: (line: string) => void;
}

/** A role's route plus what telemetry needs to price it. */
export interface ModelRoute extends LlmRoute {
  providerId: ProviderId;
  pricing: ModelPricing;
}

interface Snapshot {
  saved: StoredModelSettings;
  /** The built-in first (saved or from the environment), then the owner's. */
  providers: StoredProvider[];
  routes: Map<ModelRole, ModelRoute>;
  limits: AgentLimits;
}

const NEVER = new Date(0).toISOString();
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RETRIES = 2;

function keyHint(key: string): string | null {
  return key.length >= 8 ? key.slice(-4) : null;
}

/** Rethrows the adapter's errors with the key cut out, in case a provider echoes it back. */
function withoutSecret(llm: LlmAdapter, secret: string): LlmAdapter {
  const clean = (err: unknown): never => {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(message.split(secret).join("[key]"));
  };
  return {
    call: (req) => llm.call(req).catch(clean),
    completeJson: <T,>(req: LlmJsonRequest) => llm.completeJson<T>(req).catch(clean),
  };
}

function failing(message: string): LlmAdapter {
  return { call: () => Promise.reject(new Error(message)), completeJson: () => Promise.reject(new Error(message)) };
}

function roleProblem(role: ModelRole, provider: StoredProvider | undefined, modelId: string): string | null {
  if (!provider) return "no such provider";
  if (!provider.enabled) return `${provider.name} is disabled`;
  const model = provider.models.find((m) => m.id === modelId);
  if (!model) return `${provider.name} has no model ${modelId}`;
  if (ROLES_NEEDING_TOOLS.includes(role) && !model.capabilities.tools) {
    return `${modelId} cannot be the ${role}: it has no tool calling`;
  }
  return null;
}

export class ModelSettingsService implements LlmRouter {
  private snapshot: Snapshot;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly log: (line: string) => void;

  constructor(private readonly deps: ModelSettingsDeps) {
    this.log = deps.log ?? (() => undefined);
    this.snapshot = this.build({ providers: [], roles: [], limits: null, timeZone: null, updatedAt: NEVER });
  }

  /** Reads what is saved. Call once at start; every change through this service reloads it. */
  async load(): Promise<void> {
    this.snapshot = this.build(await this.deps.store.modelSettings.load());
  }

  route(purpose: string | undefined): ModelRoute | null {
    if (!purpose || !Object.hasOwn(ROLE_OF_PURPOSE, purpose)) return null;
    return this.snapshot.routes.get(ROLE_OF_PURPOSE[purpose]) ?? null;
  }

  limits(): AgentLimits {
    return this.snapshot.limits;
  }

  timeZone(): string {
    return this.snapshot.saved.timeZone ?? this.deps.defaultTimeZone ?? "UTC";
  }

  view(): ModelSettings {
    const { saved, providers, limits } = this.snapshot;
    return { providers: providers.map((p) => this.providerView(p)), roles: saved.roles, limits, timeZone: this.timeZone(), updatedAt: saved.updatedAt };
  }

  createProvider(input: ProviderInput): Promise<ProviderView> {
    return this.serial(async () => {
      const key = input.apiKey?.trim() || null;
      const saved = await this.deps.store.modelSettings.saveProvider({
        id: this.newId(input.name),
        name: input.name,
        kind: input.kind,
        baseUrl: input.baseUrl,
        apiKeyEnc: key ? encryptSecret(key, this.deps.encryptionKey) : null,
        keyHint: key ? keyHint(key) : null,
        headers: input.headers ?? {},
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxRetries: input.maxRetries ?? DEFAULT_RETRIES,
        enabled: input.enabled ?? true,
        builtin: false,
        models: input.models,
      });
      await this.load();
      return this.providerView(this.provider(saved.id));
    });
  }

  updateProvider(id: string, input: ProviderInput): Promise<ProviderView> {
    return this.serial(async () => {
      const current = this.provider(id);
      if (current.builtin) this.checkBuiltinInput(current, input);
      const key = input.apiKey?.trim();
      const next: SaveProviderInput = {
        id: current.id,
        name: input.name,
        kind: input.kind,
        baseUrl: input.baseUrl,
        apiKeyEnc: key === undefined ? current.apiKeyEnc : key ? encryptSecret(key, this.deps.encryptionKey) : null,
        keyHint: key === undefined ? current.keyHint : key ? keyHint(key) : null,
        headers: input.headers ?? current.headers,
        timeoutMs: input.timeoutMs ?? current.timeoutMs,
        maxRetries: input.maxRetries ?? current.maxRetries,
        enabled: input.enabled ?? current.enabled,
        builtin: current.builtin,
        models: input.models,
      };
      for (const r of this.snapshot.saved.roles.filter((r) => r.providerId === id)) {
        const problem = roleProblem(r.role, { ...next, createdAt: "", updatedAt: "" }, r.model);
        if (problem) throw new SettingsError(409, `The ${r.role} uses ${r.model} on this provider (${problem} after this change). Choose another model for it first.`);
      }
      await this.deps.store.modelSettings.saveProvider(next);
      await this.load();
      return this.providerView(this.provider(id));
    });
  }

  deleteProvider(id: string): Promise<void> {
    return this.serial(async () => {
      const current = this.provider(id);
      if (current.builtin) throw new SettingsError(400, "The built-in Anthropic provider cannot be deleted.");
      const users = this.snapshot.saved.roles.filter((r) => r.providerId === id).map((r) => r.role);
      if (users.length > 0) throw new SettingsError(409, `Used by the ${users.join(", ")} role(s). Choose another model for them first.`);
      await this.deps.store.modelSettings.deleteProvider(current.id);
      await this.load();
    });
  }

  setRoles(roles: RoleAssignment[]): Promise<ModelSettings> {
    return this.serial(async () => {
      roles.forEach((r, i) => {
        const provider = this.snapshot.providers.find((p) => p.id === r.providerId);
        const problem = roleProblem(r.role, provider, r.model);
        if (problem) throw new SettingsError(400, `${r.role}: ${problem}.`, `${i}.${provider ? "model" : "providerId"}`);
        const max = provider?.models.find((m) => m.id === r.model)?.maxOutputTokens ?? null;
        if (r.maxTokens !== null && max !== null && r.maxTokens > max) {
          throw new SettingsError(400, `${r.role}: ${r.model} writes at most ${max} tokens.`, `${i}.maxTokens`);
        }
      });
      await this.deps.store.modelSettings.saveRoles(roles);
      await this.load();
      return this.view();
    });
  }

  setLimits(limits: AgentLimits): Promise<ModelSettings> {
    return this.serial(async () => {
      await this.deps.store.modelSettings.saveLimits(limits);
      await this.load();
      return this.view();
    });
  }

  /** The zone must be canonical (parseTimeZone): the runner formats with it every turn. */
  setTimeZone(timeZone: string): Promise<ModelSettings> {
    return this.serial(async () => {
      await this.deps.store.modelSettings.saveTimeZone(timeZone);
      await this.load();
      return this.view();
    });
  }

  /** "Test connection": one tiny call to the provider. */
  async testProvider(id: string, modelId?: string): Promise<ProviderTestResult> {
    const provider = this.provider(id);
    const chosen = modelId ?? provider.models[0]?.id;
    if (!chosen) throw new SettingsError(400, "Name a model to test: this provider has none yet.", "model");
    const model: ProviderModel = provider.models.find((m) => m.id === chosen) ?? {
      id: chosen,
      label: chosen,
      contextWindow: null,
      maxOutputTokens: null,
      capabilities: { vision: false, tools: false, jsonSchema: false, effort: false },
      pricing: { inputPerMTok: null, outputPerMTok: null, cacheReadPerMTok: null, cacheWritePerMTok: null },
    };
    const started = Date.now();
    try {
      const res = await this.adapterFor(provider, model).call({
        model: chosen,
        systemBlocks: [],
        tools: [],
        messages: [{ role: "user", content: [{ type: "text", text: "Reply with the word OK." }] }],
        maxTokens: 32,
      });
      return { ok: true, model: res.model, ms: Date.now() - started, error: null, reply: res.text.slice(0, 200) || null };
    } catch (err) {
      return { ok: false, model: chosen, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err), reply: null };
    }
  }

  private build(saved: StoredModelSettings): Snapshot {
    const builtin = saved.providers.find((p) => p.builtin) ?? this.builtinFromEnv();
    const providers = [builtin, ...saved.providers.filter((p) => !p.builtin)];
    const routes = new Map<ModelRole, ModelRoute>();
    for (const r of saved.roles) {
      const provider = providers.find((p) => p.id === r.providerId);
      const problem = roleProblem(r.role, provider, r.model);
      const model = provider?.models.find((m) => m.id === r.model);
      if (problem || !provider || !model) {
        this.log(`[settings] the ${r.role} keeps its default model: ${problem ?? "unknown model"}`);
        continue;
      }
      routes.set(r.role, {
        llm: this.adapterFor(provider, model),
        model: model.id,
        effort: r.effort,
        maxTokens: r.maxTokens,
        providerId: provider.id,
        pricing: model.pricing,
      });
    }
    return { saved, providers, routes, limits: { ...DEFAULT_AGENT_LIMITS, ...saved.limits } };
  }

  private adapterFor(provider: StoredProvider, model: ProviderModel): LlmAdapter {
    if (provider.builtin) return this.deps.builtin.llm;
    let key: string | null = null;
    if (provider.apiKeyEnc) {
      try {
        key = decryptSecret(provider.apiKeyEnc, this.deps.encryptionKey);
      } catch {
        return failing(`${provider.name}: the saved API key cannot be read (AUTH_ENCRYPTION_KEY changed?). Enter it again on the settings page.`);
      }
    }
    const opts = { headers: provider.headers, timeoutMs: provider.timeoutMs, maxRetries: provider.maxRetries };
    const llm =
      provider.kind === "anthropic"
        ? // "" rather than no key: the SDK would otherwise send ANTHROPIC_API_KEY to this other endpoint.
          new AnthropicLlm({ ...opts, apiKey: key ?? "", model: model.id, baseUrl: provider.baseUrl })
        : new OpenAiCompatLlm({ ...opts, apiKey: key, baseUrl: provider.baseUrl, model });
    return key ? withoutSecret(llm, key) : llm;
  }

  private builtinFromEnv(): StoredProvider {
    return {
      id: BUILTIN_PROVIDER_ID,
      name: "Anthropic",
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKeyEnc: null,
      keyHint: null,
      headers: {},
      timeoutMs: 120_000,
      maxRetries: 4,
      enabled: true,
      builtin: true,
      models: [...new Set(this.deps.builtin.models)].map((id) => ({
        id,
        label: id,
        contextWindow: null,
        maxOutputTokens: null,
        capabilities: { vision: true, tools: true, jsonSchema: true, effort: true },
        pricing: { inputPerMTok: null, outputPerMTok: null, cacheReadPerMTok: null, cacheWritePerMTok: null },
      })),
      createdAt: NEVER,
      updatedAt: NEVER,
    };
  }

  /** The built-in provider runs on the environment's key and endpoint: only its name and models change. */
  private checkBuiltinInput(current: StoredProvider, input: ProviderInput): void {
    const fixed: Array<[keyof ProviderInput, unknown, unknown]> = [
      ["kind", input.kind, current.kind],
      ["baseUrl", input.baseUrl, current.baseUrl],
      ["timeoutMs", input.timeoutMs ?? current.timeoutMs, current.timeoutMs],
      ["maxRetries", input.maxRetries ?? current.maxRetries, current.maxRetries],
      ["enabled", input.enabled ?? current.enabled, current.enabled],
      ["headers", JSON.stringify(input.headers ?? current.headers), JSON.stringify(current.headers)],
    ];
    for (const [field, given, kept] of fixed) {
      if (given !== kept) throw new SettingsError(400, `The built-in provider's ${field} cannot change.`, field);
    }
    if (input.apiKey !== undefined) {
      throw new SettingsError(400, "The built-in provider uses ANTHROPIC_API_KEY from the environment.", "apiKey");
    }
  }

  private providerView(p: StoredProvider): ProviderView {
    const { apiKeyEnc, keyHint: hint, ...config } = p;
    if (p.builtin) {
      const envKey = this.deps.builtin.apiKey;
      return { ...config, hasKey: Boolean(envKey), keyHint: envKey ? keyHint(envKey) : null };
    }
    return { ...config, hasKey: apiKeyEnc !== null, keyHint: hint };
  }

  private provider(id: string): StoredProvider {
    const found = this.snapshot.providers.find((p) => p.id === id);
    if (!found) throw new SettingsError(404, `No provider ${id}.`);
    return found;
  }

  /** A readable id from the name ("OpenRouter" -> "openrouter"), unique among the providers. */
  private newId(name: string): ProviderId {
    const base =
      name
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "provider";
    const taken = new Set<string>(this.snapshot.providers.map((p) => p.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id as ProviderId;
  }

  /** One change at a time, so a check always sees the state its write lands on. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn, fn);
    this.writes = run.catch(() => undefined);
    return run;
  }
}
