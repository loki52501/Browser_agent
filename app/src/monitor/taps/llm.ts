/**
 * The AI layer's tap: every model call through the app's one LlmAdapter becomes an `llm` span
 * named by its purpose, with the model that answered (from the response, so a routing adapter
 * underneath is recorded as it routed), the four token counts, cost, stop reason and the shape
 * of the prompt. The prompt and reply go to the payload; system prompt and tools are shared.
 */
import type {
  LlmAdapter,
  LlmCallRequest,
  LlmCallResponse,
  LlmJsonRequest,
  LlmJsonResponse,
  LlmMessage,
  LlmUsage,
} from "../../adapters/llm/Llm";
import type { SpanTokens } from "../../model/telemetry";
import type { Telemetry } from "../Telemetry";

function tokens(usage: LlmUsage): SpanTokens {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens,
  };
}

/** Characters of each part of the prompt and the pictures in it: what makes a call big. */
function promptShape(req: LlmCallRequest): Record<string, number> {
  let messageChars = 0;
  let images = 0;
  const countBlock = (block: unknown): void => {
    const b = block as { type?: string; text?: string; content?: unknown; input?: unknown };
    if (b.type === "image") images += 1;
    else if (typeof b.text === "string") messageChars += b.text.length;
    else if (typeof b.content === "string") messageChars += b.content.length;
    else if (Array.isArray(b.content)) b.content.forEach(countBlock);
    else if (b.input) messageChars += JSON.stringify(b.input).length;
  };
  req.messages.forEach((m: LlmMessage) => m.content.forEach(countBlock));
  return {
    systemChars: req.systemBlocks.reduce((n, b) => n + b.text.length, 0),
    toolsChars: req.tools.length === 0 ? 0 : JSON.stringify(req.tools).length,
    messageChars,
    messages: req.messages.length,
    images,
  };
}

export class TracedLlm implements LlmAdapter {
  constructor(
    private readonly inner: LlmAdapter,
    private readonly telemetry: Telemetry,
  ) {}

  call(req: LlmCallRequest): Promise<LlmCallResponse> {
    return this.telemetry.span(
      {
        kind: "llm",
        name: req.purpose ?? "call",
        model: req.model ?? null,
        attrs: { effort: req.effort ?? null, maxTokens: req.maxTokens ?? null, requestedModel: req.model ?? null, ...promptShape(req) },
      },
      async (span) => {
        const shared = { system: req.systemBlocks, tools: req.tools };
        span.payload({ input: { messages: req.messages }, shared });
        const res = await this.inner.call(req);
        span.update({ model: res.model, tokens: tokens(res.usage) });
        span.set({ stopReason: res.stopReason, apiMs: res.durationMs, toolUses: res.toolUses.length });
        span.payload({ input: { messages: req.messages }, output: res.contentBlocks, shared });
        return res;
      },
    );
  }

  completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    return this.telemetry.span(
      {
        kind: "llm",
        name: req.purpose ?? req.schemaName,
        model: req.model ?? null,
        attrs: {
          effort: req.effort ?? null,
          maxTokens: req.maxTokens ?? null,
          requestedModel: req.model ?? null,
          schema: req.schemaName,
          systemChars: req.system.length,
          messageChars: req.prompt.length,
        },
      },
      async (span) => {
        span.payload({ input: { prompt: req.prompt }, shared: { system: req.system } });
        const res = await this.inner.completeJson<T>(req);
        span.update({ model: res.model, tokens: tokens(res.usage) });
        span.set({ stopReason: res.stopReason ?? null, apiMs: res.durationMs });
        span.payload({ input: { prompt: req.prompt }, output: res.data, shared: { system: req.system } });
        return res;
      },
    );
  }
}
