import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptSecret } from "../src/auth/crypto";
import type { ApiError, ModelSettings, ProviderInput, ProviderTestResult, ProviderView } from "../src/monitor/api";
import { DEFAULT_AGENT_LIMITS, type ProviderModel } from "../src/model/providers";
import { createSettingsRouter } from "../src/runner/settings/router";
import { RoutingLlm } from "../src/runner/settings/routingLlm";
import { ModelSettingsService } from "../src/runner/settings/service";
import { FakeLlm, FakeStore } from "./fakes";
import { chatReply, startFakeModelServer, type FakeModelHandler, type FakeModelServer } from "./fakes/modelServer";

const ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ENV_KEY = "sk-ant-env-key-WXYZ";
const KEY = "sk-or-v1-SECRET-key-material-7890";

const gpt: ProviderModel = {
  id: "gpt-test",
  label: "GPT test",
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  capabilities: { vision: true, tools: true, jsonSchema: true, effort: false },
  pricing: { inputPerMTok: 1, outputPerMTok: 4, cacheReadPerMTok: 0.1, cacheWritePerMTok: null },
};

interface Harness {
  url: string;
  store: FakeStore;
  settings: ModelSettingsService;
  logs: string[];
  bodies: string[];
  request<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  vi.restoreAllMocks();
});

async function harness(): Promise<Harness> {
  const store = new FakeStore();
  const logs: string[] = [];
  const settings = new ModelSettingsService({
    store,
    encryptionKey: ENCRYPTION_KEY,
    builtin: { llm: new FakeLlm(), apiKey: ENV_KEY, models: ["claude-opus-5-5", "claude-haiku-5-5", "claude-haiku-5-5"] },
    defaultTimeZone: "Europe/Paris",
    log: (line) => logs.push(line),
  });
  await settings.load();
  const app = express();
  app.use("/settings/api", createSettingsRouter(settings, (line) => logs.push(line)));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  closers.push(() => new Promise((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/settings/api`;
  const bodies: string[] = [];
  return {
    url,
    store,
    settings,
    logs,
    bodies,
    async request<T>(method: string, path: string, body?: unknown) {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      bodies.push(text);
      return { status: res.status, body: JSON.parse(text) as T };
    },
  };
}

async function modelServer(handler: FakeModelHandler): Promise<FakeModelServer> {
  const server = await startFakeModelServer(handler);
  closers.push(() => server.close());
  return server;
}

function openRouter(baseUrl = "https://openrouter.ai/api/v1"): ProviderInput {
  return { name: "OpenRouter", kind: "openai_compatible", baseUrl, apiKey: KEY, headers: { "HTTP-Referer": "https://agent.test" }, models: [gpt] };
}

describe("/settings/api", () => {
  it("with nothing saved, shows the built-in Anthropic provider on the environment's models and the default limits", async () => {
    const h = await harness();
    const { status, body } = await h.request<ModelSettings>("GET", "");
    expect(status).toBe(200);
    expect(body.roles).toEqual([]);
    expect(body.limits).toEqual(DEFAULT_AGENT_LIMITS);
    expect(body.providers).toHaveLength(1);
    expect(body.providers[0]).toMatchObject({
      id: "anthropic",
      kind: "anthropic",
      builtin: true,
      enabled: true,
      hasKey: true,
      keyHint: "WXYZ",
    });
    expect(body.providers[0].models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  });

  it("adds a provider: the key is stored encrypted and only its last 4 characters come back", async () => {
    const h = await harness();
    const created = await h.request<ProviderView>("POST", "/providers", openRouter());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: "openrouter", name: "OpenRouter", hasKey: true, keyHint: "7890", models: [gpt] });
    expect(Object.keys(created.body)).not.toContain("apiKey");
    expect(Object.keys(created.body)).not.toContain("apiKeyEnc");

    const stored = h.store.snapshotState().modelProviders[0];
    expect(JSON.stringify(h.store.snapshotState())).not.toContain(KEY);
    expect(decryptSecret(stored.apiKeyEnc!, ENCRYPTION_KEY)).toBe(KEY);

    const again = await h.request<ProviderView>("POST", "/providers", openRouter());
    expect(again.body.id).toBe("openrouter-2");
  });

  it("keeps the key when an update leaves it out, and removes it on an empty string", async () => {
    const h = await harness();
    const { body: p } = await h.request<ProviderView>("POST", "/providers", openRouter());
    const { apiKey: _omit, ...withoutKey } = openRouter();

    const kept = await h.request<ProviderView>("PUT", `/providers/${p.id}`, { ...withoutKey, name: "OpenRouter EU", timeoutMs: 30_000 });
    expect(kept.body).toMatchObject({ name: "OpenRouter EU", timeoutMs: 30_000, hasKey: true, keyHint: "7890" });

    const removed = await h.request<ProviderView>("PUT", `/providers/${p.id}`, { ...withoutKey, apiKey: "" });
    expect(removed.body).toMatchObject({ hasKey: false, keyHint: null });
  });

  it("names the field it refuses", async () => {
    const h = await harness();
    const bad = async (input: unknown) => (await h.request<ApiError>("POST", "/providers", input)).body;
    expect(await bad({ ...openRouter(), baseUrl: "ftp://x" })).toMatchObject({ field: "baseUrl" });
    expect(await bad({ ...openRouter(), kind: "gemini" })).toMatchObject({ field: "kind" });
    expect(await bad({ ...openRouter(), headers: { Authorization: "Bearer x" } })).toMatchObject({ field: "headers.Authorization" });
    expect(await bad({ ...openRouter(), models: [gpt, gpt] })).toMatchObject({ field: "models" });
    expect(await bad({ ...openRouter(), models: [{ ...gpt, capabilities: undefined }] })).toMatchObject({ field: "models.0.capabilities" });
    const notJson = await h.request<ApiError>("POST", "/providers", "{");
    expect(notJson).toEqual({ status: 400, body: { error: "The body is not valid JSON." } });
    expect((await h.request<ApiError>("PUT", "/providers/nope", openRouter())).status).toBe(404);
  });

  it("protects the built-in provider and any provider a role uses", async () => {
    const h = await harness();
    const { body: p } = await h.request<ProviderView>("POST", "/providers", openRouter());
    await h.request("PUT", "/roles", [{ role: "helper", providerId: p.id, model: "gpt-test", effort: null, maxTokens: null }]);
    const { apiKey: _omit, ...input } = openRouter();

    expect((await h.request<ApiError>("DELETE", "/providers/anthropic")).status).toBe(400);
    expect((await h.request<ApiError>("DELETE", "/providers/nope")).status).toBe(404);
    expect(await h.request<ApiError>("DELETE", `/providers/${p.id}`)).toMatchObject({ status: 409, body: { error: expect.stringContaining("helper") } });
    expect((await h.request<ApiError>("PUT", `/providers/${p.id}`, { ...input, enabled: false })).status).toBe(409);
    expect((await h.request<ApiError>("PUT", `/providers/${p.id}`, { ...input, models: [] })).status).toBe(409);
    expect((await h.request<ApiError>("PUT", `/providers/${p.id}`, { ...input, models: [{ ...gpt, capabilities: { ...gpt.capabilities, tools: false } }] })).status).toBe(409);
    expect(
      await h.request<ApiError>("PUT", "/providers/anthropic", { name: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "sk-ant-other", models: [] }),
    ).toMatchObject({ status: 400, body: { field: "apiKey" } });

    await h.request("PUT", "/roles", []);
    expect(await h.request("DELETE", `/providers/${p.id}`)).toEqual({ status: 200, body: { ok: true } });
    expect((await h.request<ModelSettings>("GET", "")).body.providers.map((x) => x.id)).toEqual(["anthropic"]);
  });

  it("lets the owner price the built-in models", async () => {
    const h = await harness();
    const priced = { ...gpt, id: "claude-opus-5-5", label: "Opus" };
    const res = await h.request<ProviderView>("PUT", "/providers/anthropic", {
      name: "Anthropic",
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      models: [priced],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: "anthropic", builtin: true, hasKey: true, keyHint: "WXYZ", models: [priced] });
  });

  it("refuses a model without tool calling for the orchestrator through the API", async () => {
    const h = await harness();
    const { body: p } = await h.request<ProviderView>("POST", "/providers", { ...openRouter(), models: [{ ...gpt, capabilities: { ...gpt.capabilities, tools: false } }] });
    const res = await h.request<ApiError>("PUT", "/roles", [{ role: "orchestrator", providerId: p.id, model: "gpt-test" }]);
    expect(res).toEqual({ status: 400, body: { error: "orchestrator: gpt-test cannot be the orchestrator: it has no tool calling.", field: "0.model" } });
    expect((await h.request<ApiError>("PUT", "/roles", [{ role: "boss", providerId: p.id, model: "gpt-test" }])).body.field).toBe("0.role");
  });

  it("saves the limits and refuses one out of range", async () => {
    const h = await harness();
    const limits = { maxHelpers: 2, helperCeilingSeconds: 90, helperMaxTurns: 8, helperMaxRounds: 1, seekMaxMoves: 5 };
    expect((await h.request<ModelSettings>("PUT", "/limits", limits)).body.limits).toEqual(limits);
    expect(h.settings.limits()).toEqual(limits);
    expect(await h.request<ApiError>("PUT", "/limits", { ...limits, maxHelpers: 5 })).toMatchObject({ status: 400, body: { field: "maxHelpers" } });
  });

  it("shows the environment's time zone until the owner saves one, keeps it across a reload, and refuses an unknown zone", async () => {
    const h = await harness();
    expect((await h.request<ModelSettings>("GET", "/")).body.timeZone).toBe("Europe/Paris");
    expect(h.settings.timeZone()).toBe("Europe/Paris");

    expect((await h.request<ModelSettings>("PUT", "/timezone", { timeZone: "america/new_york" })).body.timeZone).toBe("America/New_York");
    const reloaded = new ModelSettingsService({
      store: h.store,
      encryptionKey: ENCRYPTION_KEY,
      builtin: { llm: new FakeLlm(), apiKey: ENV_KEY, models: ["claude-opus-5-5"] },
      defaultTimeZone: "Europe/Paris",
    });
    await reloaded.load();
    expect(reloaded.timeZone()).toBe("America/New_York");

    expect(await h.request<ApiError>("PUT", "/timezone", { timeZone: "Mars/Olympus_Mons" })).toMatchObject({ status: 400, body: { field: "timeZone" } });
    expect(h.settings.timeZone()).toBe("America/New_York");
  });

  it("tests a connection with one tiny call", async () => {
    const h = await harness();
    const server = await modelServer(() => chatReply({ content: "OK" }, { model: "gpt-test-0601" }));
    const { body: p } = await h.request<ProviderView>("POST", "/providers", openRouter(server.baseUrl));
    const res = await h.request<ProviderTestResult>("POST", `/providers/${p.id}/test`, { model: "gpt-test" });
    expect(res.body).toMatchObject({ ok: true, model: "gpt-test-0601", error: null, reply: "OK" });
    expect(server.requests[0].body).toMatchObject({ model: "gpt-test", max_tokens: 32 });
    expect((await h.request("POST", "/providers/nope/test", {})).status).toBe(404);
  });

  it("never returns or logs the key, even when the provider echoes it back", async () => {
    const consoleLines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void consoleLines.push(args.map(String).join(" ")));
    }
    const h = await harness();
    const server = await modelServer((req) => ({
      status: 401,
      body: { error: { message: `Invalid API key: ${String(req.headers.authorization)}` } },
    }));

    const { body: p } = await h.request<ProviderView>("POST", "/providers", openRouter(server.baseUrl));
    await h.request("PUT", `/providers/${p.id}`, { ...openRouter(server.baseUrl), name: "OpenRouter 2" });
    await h.request("PUT", "/roles", [{ role: "orchestrator", providerId: p.id, model: "gpt-test", effort: null, maxTokens: null }]);
    await h.request("GET", "");
    const tested = await h.request<ProviderTestResult>("POST", `/providers/${p.id}/test`, {});

    const routed = await new RoutingLlm(new FakeLlm(), h.settings)
      .call({ purpose: "loop", systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
      .catch((err: Error) => err.message);

    expect(server.requests.length).toBeGreaterThanOrEqual(2);
    expect(server.requests[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(tested.body).toMatchObject({ ok: false, error: expect.stringContaining("401") });
    expect(tested.body.error).toContain("[key]");
    expect(routed).toContain("Invalid API key: Bearer [key]");

    const everything = [...h.bodies, ...h.logs, ...consoleLines, String(routed), JSON.stringify(h.store.snapshotState())].join("\n");
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY.slice(0, 20));
  });
});
