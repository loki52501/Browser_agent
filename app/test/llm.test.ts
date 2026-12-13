import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  AnthropicLlm,
  type AnthropicClientLike,
} from "../src/adapters/llm/anthropic";
import type { LlmCallRequest, LlmJsonRequest } from "../src/adapters/llm/Llm";

function makeFakeUsage(
  overrides: Partial<Anthropic.Usage> = {},
): Anthropic.Usage {
  return {
    cache_creation: null,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    inference_geo: null,
    input_tokens: 120,
    output_tokens: 45,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: "standard",
    speed: "standard",
    ...overrides,
  };
}

function makeFakeMessage(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: "msg_test_1",
    container: null,
    content: [{ type: "text", text: "ok", citations: null }],
    diagnostics: null,
    model: "claude-opus-5-5",
    role: "assistant",
    stop_details: null,
    stop_reason: "end_turn",
    stop_sequence: null,
    type: "message",
    usage: makeFakeUsage(),
    ...overrides,
  };
}

function createMockClient(
  handler: (
    params: Anthropic.MessageCreateParamsNonStreaming,
  ) => Anthropic.Message | Promise<Anthropic.Message>,
): {
  client: AnthropicClientLike;
  requests: Anthropic.MessageCreateParamsNonStreaming[];
} {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: AnthropicClientLike = {
    messages: {
      async create(params) {
        requests.push(params);
        return handler(params);
      },
    },
  };
  return { client, requests };
}

describe("AnthropicLlm", () => {
  it("attaches cache_control to cached system blocks and the last cached tool", async () => {
    const { client, requests } = createMockClient(() => makeFakeMessage());
    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    const req: LlmCallRequest = {
      systemBlocks: [
        { text: "Static instructions", cache: true },
        { text: "Dynamic turn context", cache: false },
        { text: "More dynamic context" },
      ],
      tools: [
        {
          name: "look",
          description: "Inspect page",
          inputSchema: { type: "object", properties: {} },
          cache: true,
        },
        {
          name: "act",
          description: "Perform step",
          inputSchema: {
            type: "object",
            properties: { action: { type: "string" } },
            required: ["action"],
          },
          cache: true,
        },
        {
          name: "ephemeral_tool",
          description: "Uncached tool",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    };

    await llm.call(req);

    expect(requests).toHaveLength(1);
    const sent = requests[0];
    expect(sent.system).toEqual([
      {
        type: "text",
        text: "Static instructions",
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: "Dynamic turn context" },
      { type: "text", text: "More dynamic context" },
    ]);

    expect(sent.tools).toEqual([
      {
        name: "look",
        description: "Inspect page",
        input_schema: { type: "object", properties: {} },
      },
      {
        name: "act",
        description: "Perform step",
        input_schema: {
          type: "object",
          properties: { action: { type: "string" } },
          required: ["action"],
        },
        cache_control: { type: "ephemeral" },
      },
      {
        name: "ephemeral_tool",
        description: "Uncached tool",
        input_schema: { type: "object", properties: {} },
      },
    ]);
  });

  it("omits cache_control on tools when none have cache=true", async () => {
    const { client, requests } = createMockClient(() => makeFakeMessage());
    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    await llm.call({
      systemBlocks: [],
      tools: [
        {
          name: "look",
          description: "Inspect page",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });

    expect(requests[0].system).toBeUndefined();
    expect(requests[0].tools).toEqual([
      {
        name: "look",
        description: "Inspect page",
        input_schema: { type: "object", properties: {} },
      },
    ]);
  });

  it("defaults effort to low and maxTokens to 4096, and honors overrides", async () => {
    const { client, requests } = createMockClient(() => makeFakeMessage());
    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    await llm.call({
      systemBlocks: [{ text: "Sys" }],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "One" }] }],
    });

    await llm.call({
      model: "claude-haiku-4-5",
      systemBlocks: [{ text: "Sys" }],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Two" }] }],
      effort: "high",
      maxTokens: 2048,
    });

    expect(requests[0].model).toBe("claude-opus-5-5");
    expect(requests[0].max_tokens).toBe(4096);
    expect(requests[0].output_config).toEqual({ effort: "low" });
    expect(requests[0].tools).toBeUndefined();

    expect(requests[1].model).toBe("claude-haiku-4-5");
    expect(requests[1].max_tokens).toBe(2048);
    expect(requests[1].output_config).toEqual({ effort: "high" });
  });

  it("round-trips tool_use, tool_result (text + image), and parses response blocks", async () => {
    const { client, requests } = createMockClient(() =>
      makeFakeMessage({
        stop_reason: "tool_use",
        model: "claude-sonnet-5-5",
        content: [
          { type: "text", text: "Clicking checkout now.", citations: null },
          {
            type: "tool_use",
            id: "toolu_next",
            name: "act",
            input: { action: "click", role: "button", name: "Checkout" },
            caller: { type: "direct" },
          },
        ],
      }),
    );

    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    const response = await llm.call({
      systemBlocks: [{ text: "You are a browser agent." }],
      tools: [
        {
          name: "look",
          description: "Look at page",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Buy item" },
            {
              type: "image",
              mediaType: "image/jpeg",
              base64Data: "jpeg-base64",
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Let me look." },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "look",
              input: { includeText: true },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "toolu_1",
              isError: false,
              content: [
                { type: "text", text: "URL: https://shop.test/cart" },
                {
                  type: "image",
                  mediaType: "image/png",
                  base64Data: "png-base64",
                },
              ],
            },
            {
              type: "tool_result",
              toolUseId: "toolu_2",
              isError: true,
              content: "Element not found",
            },
          ],
        },
      ],
    });

    expect(requests[0].messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Buy item" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/jpeg",
              data: "jpeg-base64",
            },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me look." },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "look",
            input: { includeText: true },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            is_error: false,
            content: [
              { type: "text", text: "URL: https://shop.test/cart" },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "png-base64",
                },
              },
            ],
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            is_error: true,
            content: "Element not found",
          },
        ],
      },
    ]);

    expect(response.text).toBe("Clicking checkout now.");
    expect(response.stopReason).toBe("tool_use");
    expect(response.model).toBe("claude-sonnet-5-5");
    expect(response.toolUses).toEqual([
      {
        id: "toolu_next",
        name: "act",
        input: { action: "click", role: "button", name: "Checkout" },
      },
    ]);
    expect(response.contentBlocks).toEqual([
      { type: "text", text: "Clicking checkout now." },
      {
        type: "tool_use",
        id: "toolu_next",
        name: "act",
        input: { action: "click", role: "button", name: "Checkout" },
      },
    ]);
  });

  it("maps cache_read_input_tokens and cache_creation_input_tokens in usage", async () => {
    const { client } = createMockClient(() =>
      makeFakeMessage({
        content: [
          { type: "text", text: "First line", citations: null },
          { type: "text", text: "Second line", citations: null },
        ],
        usage: makeFakeUsage({
          input_tokens: 350,
          output_tokens: 90,
          cache_read_input_tokens: 1800,
          cache_creation_input_tokens: 420,
        }),
      }),
    );

    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    const response = await llm.call({
      systemBlocks: [],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    });

    expect(response.text).toBe("First line\nSecond line");
    expect(response.usage).toEqual({
      inputTokens: 350,
      outputTokens: 90,
      cacheReadTokens: 1800,
      cacheWriteTokens: 420,
    });
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("defaults null cache token counts to zero", async () => {
    const { client } = createMockClient(() =>
      makeFakeMessage({
        usage: makeFakeUsage({
          input_tokens: 50,
          output_tokens: 10,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
        }),
      }),
    );

    const llm = new AnthropicLlm({
      apiKey: "test-key",
      model: "claude-opus-5-5",
      client,
    });

    const response = await llm.call({
      systemBlocks: [],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    });

    expect(response.usage).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("attaches cache_control to a message text block marked for caching, and to no other", async () => {
    const { client, requests } = createMockClient(() => makeFakeMessage());
    const llm = new AnthropicLlm({ apiKey: "test-key", model: "claude-opus-5-5", client });
    await llm.call({
      systemBlocks: [],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "notes", cache: true }, { type: "text", text: "checkpoint" }] }],
    });
    expect((requests[0] as { messages: unknown }).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "notes", cache_control: { type: "ephemeral" } }, { type: "text", text: "checkpoint" }] },
    ]);
  });

  it("sends the same request with or without a purpose tag", async () => {
    const { client, requests } = createMockClient(() => makeFakeMessage());
    const llm = new AnthropicLlm({ apiKey: "test-key", model: "claude-opus-5-5", client });
    const call: LlmCallRequest = {
      systemBlocks: [{ text: "sys", cache: true }],
      tools: [{ name: "finish", description: "d", inputSchema: { type: "object" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    };
    const json: LlmJsonRequest = { system: "s", prompt: "p", schemaName: "X", schema: { type: "object" } };

    await llm.call(call);
    await llm.call({ ...call, purpose: "loop" });
    await llm.completeJson(json).catch(() => undefined);
    await llm.completeJson({ ...json, purpose: "scope" }).catch(() => undefined);

    expect(requests[1]).toEqual(requests[0]);
    expect(requests[3]).toEqual(requests[2]);
  });

  describe("completeJson", () => {
    const schema = {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["met", "not_met", "cannot_tell"] },
        reason: { type: "string" },
      },
      required: ["verdict", "reason"],
      additionalProperties: false,
    };

    const baseJsonRequest: LlmJsonRequest = {
      system: "Verify goal completion.",
      prompt: "Goal: buy milk. Result: order confirmed.",
      schemaName: "CompletionVerdict",
      schema,
    };

    it("parses valid JSON using json_schema output_config and returns usage", async () => {
      const { client, requests } = createMockClient(() =>
        makeFakeMessage({
          model: "claude-haiku-4-5",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                verdict: "met",
                reason: "Order confirmation number observed.",
              }),
              citations: null,
            },
          ],
          usage: makeFakeUsage({
            input_tokens: 210,
            output_tokens: 30,
            cache_read_input_tokens: 150,
            cache_creation_input_tokens: 25,
          }),
        }),
      );

      const llm = new AnthropicLlm({
        apiKey: "test-key",
        model: "claude-opus-5-5",
        client,
      });

      const res = await llm.completeJson<{ verdict: string; reason: string }>({
        ...baseJsonRequest,
        model: "claude-haiku-4-5",
      });

      expect(requests[0]).toEqual({
        model: "claude-haiku-4-5",
        max_tokens: 4096,
        system: "Verify goal completion.",
        messages: [
          {
            role: "user",
            content: "Goal: buy milk. Result: order confirmed.",
          },
        ],
        output_config: {
          effort: "low",
          format: {
            type: "json_schema",
            schema,
          },
        },
      });

      expect(res.data).toEqual({
        verdict: "met",
        reason: "Order confirmation number observed.",
      });
      expect(res.model).toBe("claude-haiku-4-5");
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      expect(res.usage).toEqual({
        inputTokens: 210,
        outputTokens: 30,
        cacheReadTokens: 150,
        cacheWriteTokens: 25,
      });
    });

    it("throws a clear error when Anthropic refuses the request", async () => {
      const { client } = createMockClient(() =>
        makeFakeMessage({
          stop_reason: "refusal",
          stop_details: {
            type: "refusal",
            category: "general_harms",
            explanation: "Policy refusal",
          },
          content: [],
        }),
      );

      const llm = new AnthropicLlm({
        apiKey: "test-key",
        model: "claude-opus-5-5",
        client,
      });

      await expect(llm.completeJson(baseJsonRequest)).rejects.toThrow(
        /refused JSON completion \(CompletionVerdict\).*Policy refusal/i,
      );
    });

    it("throws a clear error on empty response text", async () => {
      const { client } = createMockClient(() =>
        makeFakeMessage({
          stop_reason: "end_turn",
          content: [],
        }),
      );

      const llm = new AnthropicLlm({
        apiKey: "test-key",
        model: "claude-opus-5-5",
        client,
      });

      await expect(llm.completeJson(baseJsonRequest)).rejects.toThrow(
        /empty text.*CompletionVerdict/i,
      );
    });

    it("throws a clear error on invalid JSON output", async () => {
      const { client } = createMockClient(() =>
        makeFakeMessage({
          stop_reason: "max_tokens",
          content: [
            { type: "text", text: '{"verdict":"met",', citations: null },
          ],
        }),
      );

      const llm = new AnthropicLlm({
        apiKey: "test-key",
        model: "claude-opus-5-5",
        client,
      });

      await expect(llm.completeJson(baseJsonRequest)).rejects.toThrow(
        /Failed to parse JSON completion \(CompletionVerdict, stopReason=max_tokens\)/,
      );
    });
  });
});
