import Anthropic from "@anthropic-ai/sdk";
import type {
  LlmAdapter,
  LlmCallRequest,
  LlmCallResponse,
  LlmContentBlock,
  LlmImageContent,
  LlmJsonRequest,
  LlmJsonResponse,
  LlmMessage,
  LlmSystemBlock,
  LlmTextContent,
  LlmToolDefinition,
  LlmToolUse,
  LlmUsage,
} from "./Llm";

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_EFFORT = "low" as const;

/** Minimal Anthropic SDK client contract required by `AnthropicLlm`. */
export interface AnthropicClientLike {
  messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
    ): Promise<Anthropic.Message>;
  };
}

/** Configuration options for constructing `AnthropicLlm`. */
export interface AnthropicLlmOptions {
  apiKey: string;
  model: string;
  client?: AnthropicClientLike;
  /** Another Anthropic-protocol endpoint (host root, e.g. https://api.anthropic.com). */
  baseUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
}

function ephemeralCacheControl(): Anthropic.CacheControlEphemeral {
  return { type: "ephemeral" };
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toTextOrImageBlock(
  block: LlmTextContent | LlmImageContent,
): Anthropic.TextBlockParam | Anthropic.ImageBlockParam {
  if (block.type === "text") {
    return { type: "text", text: block.text, ...(block.cache ? { cache_control: ephemeralCacheControl() } : {}) };
  }
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: block.mediaType,
      data: block.base64Data,
    },
  };
}

function toSystemBlocks(
  blocks: LlmSystemBlock[],
): Anthropic.TextBlockParam[] {
  return blocks.map((block) => ({
    type: "text",
    text: block.text,
    ...(block.cache ? { cache_control: ephemeralCacheControl() } : {}),
  }));
}

function toToolDefinitions(tools: LlmToolDefinition[]): Anthropic.Tool[] {
  // Attach cache_control to the last cacheable tool so Anthropic caches the
  // entire preceding tool prefix with a single cache breakpoint.
  let lastCachedIndex = -1;
  for (let i = 0; i < tools.length; i += 1) {
    if (tools[i].cache) {
      lastCachedIndex = i;
    }
  }

  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: {
      ...tool.inputSchema,
      type: "object",
    },
    ...(index === lastCachedIndex
      ? { cache_control: ephemeralCacheControl() }
      : {}),
  }));
}

function toContentBlockParam(
  block: LlmContentBlock,
): Anthropic.ContentBlockParam {
  if (block.type === "text" || block.type === "image") {
    return toTextOrImageBlock(block);
  }
  if (block.type === "tool_use") {
    return {
      type: "tool_use",
      id: block.id,
      name: block.name,
      input: block.input,
    };
  }
  return {
    type: "tool_result",
    tool_use_id: block.toolUseId,
    content:
      typeof block.content === "string"
        ? block.content
        : block.content.map(toTextOrImageBlock),
    ...(block.isError !== undefined ? { is_error: block.isError } : {}),
  };
}

function toMessageParams(messages: LlmMessage[]): Anthropic.MessageParam[] {
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content.map(toContentBlockParam),
  }));
}

function toUsage(usage: Anthropic.Usage | null | undefined): LlmUsage {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

function parseResponseBlocks(content: Anthropic.ContentBlock[]): {
  contentBlocks: LlmContentBlock[];
  toolUses: LlmToolUse[];
  text: string;
} {
  const contentBlocks: LlmContentBlock[] = [];
  const toolUses: LlmToolUse[] = [];
  const textParts: string[] = [];

  for (const block of content) {
    if (block.type === "text") {
      contentBlocks.push({ type: "text", text: block.text });
      textParts.push(block.text);
    } else if (block.type === "tool_use") {
      const input = toRecord(block.input);
      contentBlocks.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input,
      });
      toolUses.push({
        id: block.id,
        name: block.name,
        input,
      });
    }
  }

  return {
    contentBlocks,
    toolUses,
    text: textParts.join("\n"),
  };
}

/**
 * Anthropic Messages API implementation of `LlmAdapter` supporting prompt
 * caching, tool calling, multimodal inputs, and structured JSON output.
 */
export class AnthropicLlm implements LlmAdapter {
  private readonly client: AnthropicClientLike;
  private readonly model: string;

  constructor(opts: AnthropicLlmOptions) {
    // A hung connection gives up after 2 minutes and is retried (up to 4 times with backoff),
    // so a brief API or network stall does not fail the whole task.
    this.client =
      opts.client ??
      new Anthropic({
        apiKey: opts.apiKey,
        timeout: opts.timeoutMs ?? 120_000,
        maxRetries: opts.maxRetries ?? 4,
        ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}),
        ...(opts.headers ? { defaultHeaders: opts.headers } : {}),
      });
    this.model = opts.model;
  }

  async call(req: LlmCallRequest): Promise<LlmCallResponse> {
    const model = req.model ?? this.model;
    const system = toSystemBlocks(req.systemBlocks);
    const tools = toToolDefinitions(req.tools);

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: toMessageParams(req.messages),
      output_config: {
        effort: req.effort ?? DEFAULT_EFFORT,
      },
      ...(system.length > 0 ? { system } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    };

    const startedAt = Date.now();
    const response = await this.client.messages.create(params);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const parsed = parseResponseBlocks(response.content);

    return {
      contentBlocks: parsed.contentBlocks,
      toolUses: parsed.toolUses,
      text: parsed.text,
      stopReason: response.stop_reason ?? "end_turn",
      usage: toUsage(response.usage),
      durationMs,
      model: response.model ?? model,
    };
  }

  async completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    const model = req.model ?? this.model;
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: [{ role: "user", content: req.prompt }],
      output_config: {
        effort: req.effort ?? DEFAULT_EFFORT,
        format: {
          type: "json_schema",
          schema: req.schema,
        },
      },
      ...(req.system.length > 0 ? { system: req.system } : {}),
    };

    const startedAt = Date.now();
    const response = await this.client.messages.create(params);
    const durationMs = Math.max(0, Date.now() - startedAt);

    if (response.stop_reason === "refusal") {
      const detail = response.stop_details?.explanation;
      throw new Error(
        detail
          ? `Anthropic refused JSON completion (${req.schemaName}): ${detail}`
          : `Anthropic refused JSON completion (${req.schemaName})`,
      );
    }

    const rawText = parseResponseBlocks(response.content).text.trim();
    if (!rawText) {
      throw new Error(
        `Anthropic returned empty text for JSON completion (${req.schemaName}, stopReason=${response.stop_reason ?? "unknown"})`,
      );
    }

    let data: T;
    try {
      data = JSON.parse(rawText) as T;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to parse JSON completion (${req.schemaName}, stopReason=${response.stop_reason ?? "unknown"}): ${reason}`,
      );
    }

    return {
      data,
      stopReason: response.stop_reason ?? "end_turn",
      usage: toUsage(response.usage),
      durationMs,
      model: response.model ?? model,
    };
  }
}
