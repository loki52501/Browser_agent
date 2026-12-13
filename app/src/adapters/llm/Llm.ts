import type { ToolName } from "../../model/types";

/** A system prompt block, optionally marked for prompt caching. */
export type LlmSystemBlock = {
  text: string;
  cache?: boolean;
};

/** Tool schema passed to the model, optionally marked for prompt caching. */
export type LlmToolDefinition = {
  name: ToolName | string;
  description: string;
  inputSchema: Record<string, unknown>;
  cache?: boolean;
};

/** Image content payload supported in LLM messages and tool results. */
export type LlmImageContent = {
  type: "image";
  mediaType: "image/png" | "image/jpeg";
  base64Data: string;
};

/** Text content payload supported in LLM messages and tool results. */
export type LlmTextContent = {
  type: "text";
  text: string;
  /** Ends a part of the conversation that repeats from call to call, so it is read from the prompt cache. */
  cache?: boolean;
};

/** Structured block inside an LLM conversation message. */
export type LlmContentBlock =
  | LlmTextContent
  | LlmImageContent
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      toolUseId: string;
      content: string | Array<LlmTextContent | LlmImageContent>;
      isError?: boolean;
    };

/** Conversation turn sent to or returned from the model. */
export type LlmMessage = {
  role: "user" | "assistant";
  content: LlmContentBlock[];
};

/** Parsed tool invocation requested by the model. */
export type LlmToolUse = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

/** Token usage accounting for a single LLM call. */
export type LlmUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

/** Request for a tool-calling conversation turn. */
export type LlmCallRequest = {
  /** Why the call is made (an `LlmPurposeTag`); recorded by telemetry and used to pick the role's model. */
  purpose?: string;
  model?: string;
  systemBlocks: LlmSystemBlock[];
  tools: LlmToolDefinition[];
  messages: LlmMessage[];
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
};

/** Response from a tool-calling conversation turn. */
export type LlmCallResponse = {
  contentBlocks: LlmContentBlock[];
  toolUses: LlmToolUse[];
  text: string;
  stopReason: string;
  usage: LlmUsage;
  durationMs: number;
  model: string;
};

/** Request for a single-shot structured JSON completion. */
export type LlmJsonRequest = {
  /** Why the call is made (an `LlmPurposeTag`); falls back to `schemaName`. */
  purpose?: string;
  model?: string;
  system: string;
  prompt: string;
  schemaName: string;
  schema: Record<string, unknown>;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
};

/** Response from a structured JSON completion. */
export type LlmJsonResponse<T> = {
  data: T;
  /** Why the model stopped (end_turn, max_tokens, ...), when the provider says. */
  stopReason?: string;
  usage: LlmUsage;
  durationMs: number;
  model: string;
};

/** Language model adapter hiding SDK-specific request/response details. */
export interface LlmAdapter {
  call(req: LlmCallRequest): Promise<LlmCallResponse>;
  completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>>;
}
