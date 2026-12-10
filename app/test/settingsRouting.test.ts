import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmAdapter, LlmCallRequest, LlmJsonRequest } from "../src/adapters/llm/Llm";
import { BUILTIN_PROVIDER_ID, type ProviderId, type ProviderModel } from "../src/model/providers";
import { TaskRunner } from "../src/runner/taskRunner";
import { SettingsError } from "../src/runner/settings/parse";
import { RoutingLlm } from "../src/runner/settings/routingLlm";
import { ModelSettingsService } from "../src/runner/settings/service";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";
import { chatReply, startFakeModelServer, type FakeModelServer } from "./fakes/modelServer";

const ENCRYPTION_KEY = "test-encryption-key";
const SHOP = "http://127.0.0.1:4100";

function model(id: string, tools = true): ProviderModel {
  return {
    id,
    label: id,
    contextWindow: null,
    maxOutputTokens: null,
    capabilities: { vision: true, tools, jsonSchema: true, effort: false },
    pricing: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: null, cacheWritePerMTok: null },
  };
}

function shopEngine(): FakeEngine {
  return new FakeEngine({
    initialUrl: `${SHOP}/`,
    pages: {
      "/": { title: "Demo Shop Home", elements: [{ ref: "e1", role: "link", name: "Cricket Bats" }], pageText: "Welcome to Demo Shop" },
      "/bats": { title: "Cricket Bats", elements: [{ ref: "e2", role: "button", name: "Add Grade-A Bat" }], pageText: "Grade-A Bat — $129.00 — In Stock" },
    },
    transitions: { "/|link|Cricket Bats": "/bats" },
  });
}

/** Records what the runner hands to the adapter, then passes it on. */
function recording(inner: LlmAdapter): LlmAdapter & { calls: LlmCallRequest[]; json: LlmJsonRequest[] } {
  const calls: LlmCallRequest[] = [];
  const json: LlmJsonRequest[] = [];
  return {
    calls,
    json,
    call: (req) => (calls.push(structuredClone(req)), inner.call(req)),
    completeJson: (req) => (json.push(structuredClone(req)), inner.completeJson(req)),
  };
}

async function runTask(store: FakeStore, llm: LlmAdapter, text: string) {
  const runner = new TaskRunner({ store, engine: shopEngine(), llm, shopUrl: SHOP, allowRealWeb: false });
  const res = await runner.submitMessage({ channel: "telegram", externalId: randomUUID(), text });
  await runner.waitForIdle();
  return store.tasks.get((res as { taskId: string }).taskId);
}

function lookToolCallId(messages: Array<{ role: string; tool_calls?: Array<{ id: string; function: { name: string } }> }>): string {
  for (const m of [...messages].reverse()) {
    const call = m.tool_calls?.find((t) => t.function.name === "look");
    if (call) return call.id;
  }
  throw new Error("no look call in the history");
}

let server: FakeModelServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("model per role: routing", () => {
  it("with nothing saved, the runner's requests reach the environment's adapter unchanged", async () => {
    const fake = new FakeLlm();
    // The scripted run of runner.test.ts's first case.
    fake.queueToolCall("note", { kind: "criteria", text: "Confirm Grade-A Bat price" });
    fake.queueToolCall("note", { kind: "next", text: "Open the shop" });
    fake.queueToolCall("navigate", { url: `${SHOP}/` });
    fake.queueToolCall("act", { steps: [{ action: "click", role: "link", name: "Cricket Bats" }] });
    fake.queueToolCall("look", {});
    fake.queueCall((req) => {
      const look = [...req.messages].reverse().flatMap((m) => m.content).find((b) => b.type === "tool_use" && b.name === "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: "fin",
            name: "finish",
            input: {
              status: "done",
              summary: "Grade-A Bat costs $129.00.",
              evidence: [{ criterion: "Confirm Grade-A Bat price", toolCallId: (look as { id: string }).id, quote: "$129.00" }],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 1,
        model: "claude-opus-5-5",
      };
    });
    fake.queueJsonData({ verdict: "met", reason: "Price seen." });

    const store = new FakeStore();
    const settings = new ModelSettingsService({ store, encryptionKey: ENCRYPTION_KEY, builtin: { llm: fake, apiKey: null, models: ["claude-opus-5-5"] } });
    await settings.load();
    const runnerSide = recording(new RoutingLlm(fake, settings));

    const task = await runTask(store, runnerSide, "Find Grade-A Bat price");

    expect(task?.status).toBe("done");
    expect(runnerSide.calls).toHaveLength(6);
    expect(fake.callRequests).toEqual(runnerSide.calls);
    expect(fake.jsonRequests).toEqual(runnerSide.json);
    expect(runnerSide.calls.every((r) => r.purpose === "loop" && r.model === undefined)).toBe(true);
    expect(runnerSide.json.map((r) => r.purpose)).toEqual(["completion_check"]);
  });

  it("runs a task whose orchestrator and checker are an OpenAI-compatible model: tool calls and JSON go to it", async () => {
    const turns: Array<(body: Record<string, unknown>) => ReturnType<typeof chatReply>> = [
      () => chatReply({ tool_calls: [{ id: "call_1", name: "note", arguments: JSON.stringify({ kind: "criteria", text: "Confirm Grade-A Bat price" }) }] }),
      () => chatReply({ tool_calls: [{ id: "call_2", name: "navigate", arguments: JSON.stringify({ url: `${SHOP}/bats` }) }] }),
      () => chatReply({ content: "Reading the page.", tool_calls: [{ id: "call_3", name: "look", arguments: "{}" }] }),
      (body) =>
        chatReply({
          tool_calls: [
            {
              id: "call_4",
              name: "finish",
              arguments: JSON.stringify({
                status: "done",
                summary: "Grade-A Bat costs $129.00.",
                evidence: [{ criterion: "Confirm Grade-A Bat price", toolCallId: lookToolCallId(body.messages as never), quote: "$129.00" }],
              }),
            },
          ],
        }),
    ];
    server = await startFakeModelServer((req) =>
      req.body.response_format
        ? chatReply({ content: JSON.stringify({ verdict: "met", reason: "The look shows $129.00." }) }, { model: "gpt-route" })
        : { ...turns.shift()!(req.body) },
    );

    const store = new FakeStore();
    const fallback = new FakeLlm();
    const settings = new ModelSettingsService({ store, encryptionKey: ENCRYPTION_KEY, builtin: { llm: fallback, apiKey: null, models: ["claude-opus-5-5"] } });
    await settings.load();
    const provider = await settings.createProvider({
      name: "Local GPT",
      kind: "openai_compatible",
      baseUrl: server.baseUrl,
      apiKey: "sk-route-secret-1234",
      models: [model("gpt-route")],
    });
    await settings.setRoles([
      { role: "orchestrator", providerId: provider.id, model: "gpt-route", effort: null, maxTokens: null },
      { role: "checker", providerId: provider.id, model: "gpt-route", effort: null, maxTokens: null },
    ]);

    const task = await runTask(store, new RoutingLlm(fallback, settings), "Find Grade-A Bat price");

    expect(task?.status).toBe("done");
    expect(fallback.callRequests).toEqual([]);
    expect(fallback.jsonRequests).toEqual([]);
    const sent = server.requests.map((r) => r.body);
    expect(sent).toHaveLength(5);
    expect(server.requests.every((r) => r.headers.authorization === "Bearer sk-route-secret-1234")).toBe(true);
    expect(sent.every((b) => b.model === "gpt-route")).toBe(true);
    expect((sent[0].tools as Array<{ function: { name: string } }>).map((t) => t.function.name)).toContain("finish");
    expect(sent[4].response_format).toMatchObject({ type: "json_schema", json_schema: { name: "CompletionVerdict" } });
    const toolCalls = await store.toolCalls.listByTask(task!.id);
    expect(toolCalls.find((t) => t.toolName === "look")?.resultText).toContain("$129.00");
    const llmCalls = await store.llmCalls.listByTask(task!.id);
    expect(llmCalls.map((c) => c.purpose)).toEqual(["loop", "loop", "loop", "loop", "completion_check"]);
    expect(llmCalls.at(-1)?.model).toBe("gpt-route");
  });

  it("applies the role's model, effort and max tokens, leaves other roles alone, and follows a change at once", async () => {
    const fake = new FakeLlm();
    const store = new FakeStore();
    const settings = new ModelSettingsService({
      store,
      encryptionKey: ENCRYPTION_KEY,
      builtin: { llm: fake, apiKey: null, models: ["claude-opus-5-5", "claude-haiku-5-5"] },
    });
    await settings.load();
    const llm = new RoutingLlm(fake, settings);
    const json = (purpose: string): LlmJsonRequest => ({ purpose, model: "env-model", system: "", prompt: "p", schemaName: "S", schema: {}, effort: "low", maxTokens: 512 });

    await settings.setRoles([{ role: "memory", providerId: BUILTIN_PROVIDER_ID, model: "claude-haiku-5-5", effort: "high", maxTokens: 1000 }]);
    fake.queueJsonData({}).queueJsonData({});
    await llm.completeJson(json("learning"));
    await llm.completeJson(json("completion_check"));
    expect(fake.jsonRequests.map((r) => [r.purpose, r.model, r.effort, r.maxTokens])).toEqual([
      ["learning", "claude-haiku-5-5", "high", 1000],
      ["completion_check", "env-model", "low", 512],
    ]);

    await settings.setRoles([]);
    fake.queueJsonData({});
    await llm.completeJson(json("learning"));
    expect(fake.jsonRequests.at(-1)).toEqual(json("learning"));
  });

  it("refuses a model without tool calling for the orchestrator, helper and seek, and takes it for compose", async () => {
    const store = new FakeStore();
    const settings = new ModelSettingsService({ store, encryptionKey: ENCRYPTION_KEY, builtin: { llm: new FakeLlm(), apiKey: null, models: ["m"] } });
    await settings.load();
    const p = await settings.createProvider({ name: "Text only", kind: "openai_compatible", baseUrl: "http://127.0.0.1:9/v1", models: [model("plain", false)] });

    for (const role of ["orchestrator", "helper", "seek"] as const) {
      const err = await settings.setRoles([{ role, providerId: p.id, model: "plain", effort: null, maxTokens: null }]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SettingsError);
      expect(err).toMatchObject({ status: 400, field: "0.model", message: `${role}: plain cannot be the ${role}: it has no tool calling.` });
    }
    expect(settings.view().roles).toEqual([]);

    await settings.setRoles([{ role: "compose", providerId: p.id, model: "plain", effort: null, maxTokens: null }]);
    expect(settings.view().roles.map((r) => r.role)).toEqual(["compose"]);
    expect(settings.route("compose.write")?.providerId).toBe(p.id as ProviderId);
    expect(settings.route("loop")).toBeNull();
  });
});
