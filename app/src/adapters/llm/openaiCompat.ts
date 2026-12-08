/**
 * An `LlmAdapter` for any provider that speaks OpenAI's chat completions protocol (OpenAI,
 * OpenRouter, Together, Groq, Ollama, vLLM, LM Studio, ...), over `fetch` with no SDK. What it
 * sends follows the model's capabilities: no images to a model without vision, JSON asked for
 * in the prompt when the model has no json_schema mode, an effort only to a reasoning model.
 */
import type {
  LlmAdapter,
  LlmCallRequest,
  LlmCallResponse,
  LlmContentBlock,
  LlmImageContent,
  LlmJsonRequest,
  LlmJsonResponse,
  LlmMessage,
  LlmTextContent,
  LlmToolUse,
  LlmUsage,
} from "./Llm";

const DEFAULT_MAX_TOKENS = 4096;
const NO_VISION_NOTE = "(screenshot left out: this model cannot see images)";

/** The model this adapter talks to and what it can do (structurally a `ProviderModel`). */
export interface OpenAiCompatModel {
  id: string;
  maxOutputTokens: number | null;
  capabilities: { vision: boolean; tools: boolean; jsonSchema: boolean; effort: boolean };
}

export interface OpenAiCompatOptions {
  /** Ends before /chat/completions, e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1 */
  baseUrl: string;
  /** Sent as a Bearer token; null for a local server without one. */
  apiKey: string | null;
  headers?: Record<string, string>;
  model: OpenAiCompatModel;
  timeoutMs?: number;
  maxRetries?: number;
  /** First retry pause; doubled on each retry. */
  retryDelayMs?: number;
}

type ChatPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatCompletion {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string | Array<{ type?: string; text?: string }> | null; tool_calls?: Partial<ChatToolCall>[]; refusal?: string | null };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null };
}

/** An HTTP error from the provider; `retryable` for rate limits and server trouble. */
class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`HTTP ${status}: ${body.slice(0, 500)}`);
  }
  get retryable(): boolean {
    return this.status === 408 || this.status === 409 || this.status === 429 || this.status >= 500;
  }
}

const STOP_REASONS: Record<string, string> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

function imageUrl(image: LlmImageContent): ChatPart {
  return { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.base64Data}` } };
}

function userContent(parts: ChatPart[]): string | ChatPart[] {
  return parts.every((p) => p.type === "text") ? parts.map((p) => (p as { text: string }).text).join("\n\n") : parts;
}

/** Our messages as chat messages. Tool results become `tool` messages; their images follow in a user message. */
function toChatMessages(system: string, messages: LlmMessage[], vision: boolean): ChatMessage[] {
  const out: ChatMessage[] = system ? [{ role: "system", content: system }] : [];
  for (const msg of messages) {
    if (msg.role === "assistant") {
      const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      const toolCalls: ChatToolCall[] = msg.content.flatMap((b) =>
        b.type === "tool_use" ? [{ id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input) } }] : [],
      );
      out.push(toolCalls.length > 0 ? { role: "assistant", content: text || null, tool_calls: toolCalls } : { role: "assistant", content: text });
      continue;
    }
    const parts: ChatPart[] = [];
    for (const block of msg.content) {
      if (block.type === "text") parts.push({ type: "text", text: block.text });
      else if (block.type === "image") parts.push(vision ? imageUrl(block) : { type: "text", text: NO_VISION_NOTE });
      else if (block.type === "tool_result") {
        const items: Array<LlmTextContent | LlmImageContent> =
          typeof block.content === "string" ? [{ type: "text", text: block.content }] : block.content;
        const images = items.filter((i): i is LlmImageContent => i.type === "image");
        let text = items.flatMap((i) => (i.type === "text" ? [i.text] : [])).join("\n");
        if (images.length > 0 && !vision) text = text ? `${text}\n${NO_VISION_NOTE}` : NO_VISION_NOTE;
        out.push({ role: "tool", tool_call_id: block.toolUseId, content: block.isError ? `Error: ${text}` : text });
        if (images.length > 0 && vision) {
          parts.push({ type: "text", text: "Image from the tool result above:" }, ...images.map(imageUrl));
        }
      }
    }
    if (parts.length > 0) out.push({ role: "user", content: userContent(parts) });
  }
  return out;
}

function toUsage(usage: ChatCompletion["usage"]): LlmUsage {
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached),
    outputTokens: usage?.completion_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

function replyText(content: string | Array<{ type?: string; text?: string }> | null | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? []).flatMap((p) => (typeof p.text === "string" ? [p.text] : [])).join("");
}

function parseArguments(raw: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw || "{}");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The JSON object in a reply that may wrap it in prose or a ``` fence. */
function parseJsonReply(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error("no JSON object in the reply");
  }
}

export class OpenAiCompatLlm implements LlmAdapter {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  /** Newer OpenAI models refuse max_tokens; learned from the first such refusal. */
  private tokensField: "max_tokens" | "max_completion_tokens" = "max_tokens";

  constructor(private readonly opts: OpenAiCompatOptions) {
    this.url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? 1_000;
  }

  async call(req: LlmCallRequest): Promise<LlmCallResponse> {
    const { model } = this.opts;
    const system = req.systemBlocks.map((b) => b.text).join("\n\n");
    const body: Record<string, unknown> = {
      model: req.model ?? model.id,
      messages: toChatMessages(system, req.messages, model.capabilities.vision),
      ...(req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: { ...t.inputSchema, type: "object" } },
            })),
          }
        : {}),
      ...this.limits(req),
    };

    const startedAt = Date.now();
    const completion = await this.post(body);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const choice = completion.choices?.[0];
    const text = replyText(choice?.message?.content);
    const toolUses: LlmToolUse[] = (choice?.message?.tool_calls ?? []).map((t, i) => ({
      id: t.id || `call_${startedAt}_${i}`,
      name: t.function?.name ?? "",
      input: parseArguments(t.function?.arguments),
    }));
    const contentBlocks: LlmContentBlock[] = [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...toolUses.map((u) => ({ type: "tool_use" as const, ...u })),
    ];
    const finish = choice?.finish_reason ?? "stop";
    return {
      contentBlocks,
      toolUses,
      text,
      stopReason: toolUses.length > 0 ? "tool_use" : (STOP_REASONS[finish] ?? finish),
      usage: toUsage(completion.usage),
      durationMs,
      model: completion.model ?? (body.model as string),
    };
  }

  async completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    const { model } = this.opts;
    const schemaMode = model.capabilities.jsonSchema;
    const system = schemaMode
      ? req.system
      : [req.system, `Reply with only a JSON object that matches this JSON Schema, and nothing else:\n${JSON.stringify(req.schema)}`]
          .filter((s) => s.length > 0)
          .join("\n\n");
    const body: Record<string, unknown> = {
      model: req.model ?? model.id,
      messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: req.prompt }],
      ...this.limits(req),
      ...(schemaMode
        ? { response_format: { type: "json_schema", json_schema: { name: req.schemaName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64), schema: req.schema } } }
        : {}),
    };

    const startedAt = Date.now();
    const completion = await this.post(body);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const message = completion.choices?.[0]?.message;
    if (message?.refusal) throw new Error(`The model refused the JSON completion (${req.schemaName}): ${message.refusal}`);
    const text = replyText(message?.content);
    let data: T;
    try {
      data = parseJsonReply(text) as T;
    } catch (err) {
      throw new Error(
        `The model's reply is not JSON (${req.schemaName}, finish=${completion.choices?.[0]?.finish_reason ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { data, usage: toUsage(completion.usage), durationMs, model: completion.model ?? (body.model as string) };
  }

  /** max tokens (within the model's output limit) and, for a reasoning model, the effort. */
  private limits(req: { maxTokens?: number; effort?: "low" | "medium" | "high" }): Record<string, unknown> {
    const { maxOutputTokens, capabilities } = this.opts.model;
    const wanted = req.maxTokens ?? DEFAULT_MAX_TOKENS;
    return {
      [this.tokensField]: maxOutputTokens === null ? wanted : Math.min(wanted, maxOutputTokens),
      ...(capabilities.effort ? { reasoning_effort: req.effort ?? "low" } : {}),
    };
  }

  /** One request with retries on rate limits, server errors, network errors and time-outs. */
  private async post(body: Record<string, unknown>): Promise<ChatCompletion> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.postOnce(body);
      } catch (err) {
        if (err instanceof ProviderHttpError && err.status === 400 && this.tokensField === "max_tokens" && err.body.includes("max_completion_tokens")) {
          this.tokensField = "max_completion_tokens";
          body.max_completion_tokens = body.max_tokens;
          delete body.max_tokens;
          return this.post(body);
        }
        const retryable = !(err instanceof ProviderHttpError) || err.retryable;
        if (!retryable || attempt >= this.maxRetries) throw err;
        await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** attempt));
      }
    }
  }

  private async postOnce(body: Record<string, unknown>): Promise<ChatCompletion> {
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.opts.headers,
          ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") throw new Error(`no answer within ${this.timeoutMs} ms from ${this.url}`);
      throw err;
    }
    if (!res.ok) throw new ProviderHttpError(res.status, text);
    try {
      return JSON.parse(text) as ChatCompletion;
    } catch {
      throw new Error(`HTTP ${res.status}: the provider's reply is not JSON: ${text.slice(0, 200)}`);
    }
  }
}
