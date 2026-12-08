import { afterEach, describe, expect, it } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { OpenAiCompatLlm, type OpenAiCompatOptions } from "../src/adapters/llm/openaiCompat";
import { chatReply, startFakeModelServer, type FakeModelHandler, type FakeModelServer } from "./fakes/modelServer";

const ALL = { vision: true, tools: true, jsonSchema: true, effort: true };
const NONE = { vision: false, tools: true, jsonSchema: false, effort: false };

let server: FakeModelServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function adapter(
  handler: FakeModelHandler,
  opts: Partial<OpenAiCompatOptions> & { capabilities?: typeof ALL; maxOutputTokens?: number | null } = {},
): Promise<OpenAiCompatLlm> {
  server = await startFakeModelServer(handler);
  return new OpenAiCompatLlm({
    baseUrl: server.baseUrl,
    apiKey: "sk-test-abcd",
    timeoutMs: 5_000,
    maxRetries: 0,
    retryDelayMs: 1,
    ...opts,
    model: { id: "gpt-test", maxOutputTokens: opts.maxOutputTokens ?? null, capabilities: opts.capabilities ?? ALL },
  });
}

const roundTrip: LlmCallRequest["messages"] = [
  { role: "user", content: [{ type: "text", text: "Find seats" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Looking" },
      { type: "tool_use", id: "t1", name: "observe", input: {} },
    ],
  },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: "t1",
        content: [
          { type: "text", text: "Seat map" },
          { type: "image", mediaType: "image/png", base64Data: "AAAA" },
        ],
      },
      { type: "text", text: "Continue" },
    ],
  },
];

describe("OpenAiCompatLlm (chat completions over fetch)", () => {
  it("sends a tool-calling turn in the chat completions format and reads the tool calls back", async () => {
    const llm = await adapter(
      () =>
        chatReply(
          { content: "Done looking", tool_calls: [{ id: "call_1", name: "finish", arguments: '{"status":"done"}' }] },
          { model: "gpt-test-2026", promptTokens: 120, completionTokens: 30, cachedTokens: 100 },
        ),
      { headers: { "X-Title": "agent" } },
    );

    const res = await llm.call({
      purpose: "loop",
      systemBlocks: [{ text: "Rules A", cache: true }, { text: "Rules B" }],
      tools: [{ name: "finish", description: "End the task", inputSchema: { type: "object", properties: { status: { type: "string" } } } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      effort: "medium",
      maxTokens: 500,
    });

    const sent = server!.requests[0];
    expect(sent.method).toBe("POST");
    expect(sent.path).toBe("/v1/chat/completions");
    expect(sent.headers.authorization).toBe("Bearer sk-test-abcd");
    expect(sent.headers["x-title"]).toBe("agent");
    expect(sent.body).toEqual({
      model: "gpt-test",
      messages: [
        { role: "system", content: "Rules A\n\nRules B" },
        { role: "user", content: "Go" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "finish", description: "End the task", parameters: { type: "object", properties: { status: { type: "string" } } } },
        },
      ],
      max_tokens: 500,
      reasoning_effort: "medium",
    });
    expect(res).toMatchObject({
      text: "Done looking",
      toolUses: [{ id: "call_1", name: "finish", input: { status: "done" } }],
      contentBlocks: [
        { type: "text", text: "Done looking" },
        { type: "tool_use", id: "call_1", name: "finish", input: { status: "done" } },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 20, outputTokens: 30, cacheReadTokens: 100, cacheWriteTokens: 0 },
      model: "gpt-test-2026",
    });
  });

  it("replays a tool round trip: the result is a tool message and its screenshot a user image", async () => {
    const llm = await adapter(() => chatReply({ content: "ok" }), { capabilities: { ...ALL, effort: false } });

    await llm.call({ systemBlocks: [], tools: [], messages: roundTrip });

    expect(server!.requests[0].body).toEqual({
      model: "gpt-test",
      messages: [
        { role: "user", content: "Find seats" },
        {
          role: "assistant",
          content: "Looking",
          tool_calls: [{ id: "t1", type: "function", function: { name: "observe", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "t1", content: "Seat map" },
        {
          role: "user",
          content: [
            { type: "text", text: "Image from the tool result above:" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            { type: "text", text: "Continue" },
          ],
        },
      ],
      max_tokens: 4096,
    });
  });

  it("sends no image to a model without vision and says one was left out", async () => {
    const llm = await adapter(() => chatReply({ content: "ok" }), { capabilities: NONE });

    await llm.call({ systemBlocks: [], tools: [], messages: roundTrip, effort: "high" });

    const body = server!.requests[0].body;
    expect(JSON.stringify(body)).not.toContain("image_url");
    expect(JSON.stringify(body)).not.toContain("AAAA");
    expect(body.reasoning_effort).toBeUndefined();
    expect((body.messages as unknown[])[2]).toEqual({
      role: "tool",
      tool_call_id: "t1",
      content: "Seat map\n(screenshot left out: this model cannot see images)",
    });
  });

  it("marks a failed tool result as an error", async () => {
    const llm = await adapter(() => chatReply({ content: "ok" }));
    await llm.call({
      systemBlocks: [],
      tools: [],
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "act", input: { steps: [] } }] },
        { role: "user", content: [{ type: "tool_result", toolUseId: "t9", content: "No such button", isError: true }] },
      ],
    });
    expect((server!.requests[0].body.messages as unknown[]).slice(0, 2)).toEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "t9", type: "function", function: { name: "act", arguments: '{"steps":[]}' } }] },
      { role: "tool", tool_call_id: "t9", content: "Error: No such button" },
    ]);
  });

  it("asks for JSON with a json_schema response format when the model has one", async () => {
    const schema = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
    const llm = await adapter(() => chatReply({ content: '{"verdict":"met"}' }));

    const res = await llm.completeJson<{ verdict: string }>({
      purpose: "completion_check",
      system: "Check it.",
      prompt: "Claimed: done",
      schemaName: "CompletionVerdict",
      schema,
      effort: "low",
      maxTokens: 512,
    });

    expect(res.data).toEqual({ verdict: "met" });
    expect(server!.requests[0].body).toEqual({
      model: "gpt-test",
      messages: [
        { role: "system", content: "Check it." },
        { role: "user", content: "Claimed: done" },
      ],
      max_tokens: 512,
      reasoning_effort: "low",
      response_format: { type: "json_schema", json_schema: { name: "CompletionVerdict", schema } },
    });
  });

  it("asks for JSON in the prompt when the model has no schema mode, and reads a fenced reply", async () => {
    const schema = { type: "object", properties: { scope: { enum: ["lookup", "action"] } } };
    const llm = await adapter(() => chatReply({ content: 'Sure.\n```json\n{"scope":"lookup"}\n```' }), { capabilities: NONE });

    const res = await llm.completeJson<{ scope: string }>({ system: "Classify.", prompt: "what time is it", schemaName: "task_scope", schema });

    expect(res.data).toEqual({ scope: "lookup" });
    const body = server!.requests[0].body as { messages: Array<{ content: string }>; response_format?: unknown };
    expect(body.response_format).toBeUndefined();
    expect(body.messages[0].content).toContain("Classify.");
    expect(body.messages[0].content).toContain(JSON.stringify(schema));
  });

  it("fails clearly on a refusal or a reply that is not JSON", async () => {
    const llm = await adapter((_req, i) => (i === 0 ? chatReply({ refusal: "I can't help with that." }) : chatReply({ content: "no json here" })));
    const req = { system: "", prompt: "p", schemaName: "X", schema: {} };
    await expect(llm.completeJson(req)).rejects.toThrow(/refused.*I can't help with that/);
    await expect(llm.completeJson(req)).rejects.toThrow(/not JSON/);
  });

  it("maps finish reasons to the app's stop reasons", async () => {
    const reasons = ["length", "stop", "content_filter"];
    const llm = await adapter((_req, i) => chatReply({ content: "x" }, { finishReason: reasons[i] }));
    const req: LlmCallRequest = { systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] };
    const got = [];
    for (const _ of reasons) got.push((await llm.call(req)).stopReason);
    expect(got).toEqual(["max_tokens", "end_turn", "refusal"]);
  });

  it("keeps max tokens within the model's output limit", async () => {
    const llm = await adapter(() => chatReply({ content: "ok" }), { maxOutputTokens: 256 });
    const req: LlmCallRequest = { systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] };
    await llm.call(req);
    await llm.call({ ...req, maxTokens: 100 });
    expect(server!.requests.map((r) => r.body.max_tokens)).toEqual([256, 100]);
  });

  it("switches to max_completion_tokens when the server asks for it, and keeps it", async () => {
    const llm = await adapter((req) =>
      "max_tokens" in req.body
        ? {
            status: 400,
            body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } },
          }
        : chatReply({ content: "ok" }),
    );
    const req: LlmCallRequest = { systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }], maxTokens: 64 };

    expect((await llm.call(req)).text).toBe("ok");
    expect((await llm.call(req)).text).toBe("ok");
    expect(server!.requests.map((r) => [r.body.max_tokens, r.body.max_completion_tokens])).toEqual([
      [64, undefined],
      [undefined, 64],
      [undefined, 64],
    ]);
  });

  it("retries a server error and a rate limit, but not a refused key", async () => {
    const statuses = [503, 429, 200];
    const llm = await adapter(
      (_req, i) => (statuses[i] === 200 ? chatReply({ content: "ok" }) : { status: statuses[i], body: { error: { message: "busy" } } }),
      { maxRetries: 2 },
    );
    const req: LlmCallRequest = { systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] };
    expect((await llm.call(req)).text).toBe("ok");
    expect(server!.requests).toHaveLength(3);
    await server!.close();

    const denied = await adapter(() => ({ status: 401, body: { error: { message: "Invalid API key" } } }), { maxRetries: 3 });
    await expect(denied.call(req)).rejects.toThrow(/401.*Invalid API key/);
    expect(server!.requests).toHaveLength(1);
  });

  it("gives up on a provider that does not answer in time", async () => {
    const llm = await adapter(() => ({ body: {}, delayMs: 2_000 }), { timeoutMs: 150 });
    const req: LlmCallRequest = { systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] };
    await expect(llm.call(req)).rejects.toThrow(/no answer within 150 ms/);
  });

  it("sends no Authorization header when the provider has no key (a local server)", async () => {
    const llm = await adapter(() => chatReply({ content: "ok" }), { apiKey: null });
    await llm.call({ systemBlocks: [], tools: [], messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] });
    expect(server!.requests[0].headers.authorization).toBeUndefined();
  });
});
