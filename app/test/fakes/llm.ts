import type {
  LlmAdapter,
  LlmCallRequest,
  LlmCallResponse,
  LlmContentBlock,
  LlmJsonRequest,
  LlmJsonResponse,
  LlmToolUse,
  LlmUsage,
} from "../../src/adapters/llm/Llm";

export type ScriptedCallResponse =
  | Partial<LlmCallResponse>
  | ((req: LlmCallRequest) => LlmCallResponse | Promise<LlmCallResponse>)
  | Error;

export type ScriptedJsonResponse<T = unknown> =
  | (Partial<LlmJsonResponse<T>> & { data: T })
  | ((req: LlmJsonRequest) => LlmJsonResponse<T> | Promise<LlmJsonResponse<T>>)
  | Error;

const DEFAULT_USAGE: LlmUsage = {
  inputTokens: 100,
  outputTokens: 25,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

function normalizeCallResponse(partial: Partial<LlmCallResponse>): LlmCallResponse {
  const toolUses: LlmToolUse[] = partial.toolUses
    ? structuredClone(partial.toolUses)
    : [];
  const text = partial.text ?? "";

  let contentBlocks: LlmContentBlock[];
  if (partial.contentBlocks) {
    contentBlocks = structuredClone(partial.contentBlocks);
  } else {
    contentBlocks = [];
    if (text.length > 0) {
      contentBlocks.push({ type: "text", text });
    }
    for (const toolUse of toolUses) {
      contentBlocks.push({
        type: "tool_use",
        id: toolUse.id,
        name: toolUse.name,
        input: structuredClone(toolUse.input),
      });
    }
  }

  return {
    contentBlocks,
    toolUses,
    text,
    stopReason: partial.stopReason ?? (toolUses.length > 0 ? "tool_use" : "end_turn"),
    usage: partial.usage ? { ...partial.usage } : { ...DEFAULT_USAGE },
    durationMs: partial.durationMs ?? 5,
    model: partial.model ?? "claude-sonnet-4-5",
  };
}

/**
 * In-memory `LlmAdapter` that serves queued scripted responses and records
 * deep-cloned `LlmCallRequest` and `LlmJsonRequest` payloads for assertions.
 */
export class FakeLlm implements LlmAdapter {
  public readonly callRequests: LlmCallRequest[] = [];
  public readonly jsonRequests: LlmJsonRequest[] = [];

  private readonly callQueue: ScriptedCallResponse[] = [];
  private readonly jsonQueue: ScriptedJsonResponse<unknown>[] = [];
  private toolUseSeq = 0;

  /** Queues a scripted response, handler, or error for the next `call`. */
  queueCall(response: ScriptedCallResponse): this {
    this.callQueue.push(response);
    return this;
  }

  /** Convenience helper to queue a single tool invocation response. */
  queueToolCall(
    name: string,
    input: Record<string, unknown>,
    opts?: { id?: string; text?: string; model?: string; usage?: Partial<LlmUsage> }
  ): this {
    this.toolUseSeq += 1;
    const id = opts?.id ?? `tool_${this.toolUseSeq}`;
    return this.queueCall({
      text: opts?.text ?? "",
      toolUses: [{ id, name, input }],
      stopReason: "tool_use",
      model: opts?.model,
      usage: opts?.usage ? { ...DEFAULT_USAGE, ...opts.usage } : undefined,
    });
  }

  /** Queues a scripted response, handler, or error for the next `completeJson`. */
  queueJson<T>(response: ScriptedJsonResponse<T>): this {
    this.jsonQueue.push(response as ScriptedJsonResponse<unknown>);
    return this;
  }

  /** Convenience helper to queue raw typed data for the next `completeJson`. */
  queueJsonData<T>(data: T, usage?: Partial<LlmUsage>): this {
    return this.queueJson<T>({
      data,
      usage: usage ? { ...DEFAULT_USAGE, ...usage } : { ...DEFAULT_USAGE },
    });
  }

  async call(req: LlmCallRequest): Promise<LlmCallResponse> {
    const recorded = structuredClone(req);
    this.callRequests.push(recorded);

    const next = this.callQueue.shift();
    if (!next) {
      throw new Error(
        `FakeLlm: no scripted call response queued (call #${this.callRequests.length})`
      );
    }
    if (next instanceof Error) {
      throw next;
    }
    if (typeof next === "function") {
      return next(recorded);
    }
    return normalizeCallResponse(next);
  }

  async completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    const recorded = structuredClone(req);
    this.jsonRequests.push(recorded);

    const next = this.jsonQueue.shift();
    if (!next) {
      throw new Error(
        `FakeLlm: no scripted JSON response queued (call #${this.jsonRequests.length})`
      );
    }
    if (next instanceof Error) {
      throw next;
    }
    if (typeof next === "function") {
      return (await next(recorded)) as LlmJsonResponse<T>;
    }
    return {
      data: structuredClone(next.data) as T,
      ...(next.stopReason ? { stopReason: next.stopReason } : {}),
      usage: next.usage ? { ...next.usage } : { ...DEFAULT_USAGE },
      durationMs: next.durationMs ?? 5,
      model: next.model ?? "claude-haiku-4-5",
    };
  }
}
