import type {
  LlmContentBlock,
  LlmMessage,
  LlmSystemBlock,
  LlmToolDefinition,
} from "../adapters/llm/Llm";
import type { Checkpoint, Snapshot, ToolName } from "../model/types";
import { renderCheckpointText } from "./checkpoint";
import { formatSnapshotText } from "./snapshotText";
import { isObserveTool } from "./primitives/toolNames";
import { readPageStub } from "./readPage";
import { ACT_PAGE_VIEW_MARKER } from "./primitives/pageView";
import { DEFAULT_SYSTEM_PROMPT, RUNNER_TOOLS } from "./tools";

const DEFAULT_FULL_TURNS_KEPT = 4;
const DEFAULT_CONTEXT_TOKEN_BUDGET = 24_000;
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKEN_ESTIMATE = 1_600;

/** Tool call emitted by the assistant during a completed turn. */
export interface ContextToolCall {
  id: string;
  name: ToolName | string;
  input: Record<string, unknown>;
  /** For run_script: the primitives it ran, shown as one-line stubs under its result. */
  children?: ContextToolResult[];
}

/** Result returned for a tool call during a completed turn. */
export interface ContextToolResult {
  toolCallId: string;
  toolName: ToolName | string;
  resultText: string;
  isError?: boolean;
  snapshot?: Snapshot;
  screenshotBase64?: string;
  screenshotMediaType?: "image/png" | "image/jpeg";
}

/** Single historical conversation turn used to assemble LLM prompt context. */
export interface ContextTurn {
  turn: number;
  ownerMessages?: string[];
  assistantText: string;
  toolCalls: ContextToolCall[];
  toolResults: ContextToolResult[];
}

/** Inputs required to construct a 4-part prompt-cached LLM request context. */
export interface BuildContextInput {
  goal: string;
  checkpoint: Checkpoint;
  turns: ContextTurn[];
  systemPrompt?: string;
  stablePersonaText?: string;
  tools?: LlmToolDefinition[];
  retrievedMemoryText?: string;
  previousTaskSummary?: string;
  pendingOwnerMessages?: string[];
  /** The owner's local date and time, sent on the newest user turn only so the cached prefix holds. */
  now?: string;
  fullTurnsKept?: number;
  contextTokenBudget?: number;
}

/** Assembled prompt context plus compaction diagnostics. */
export interface BuildContextOutput {
  systemBlocks: LlmSystemBlock[];
  tools: LlmToolDefinition[];
  messages: LlmMessage[];
  estimatedTokens: number;
  fullTurnsKept: number;
  compactedTurns: number;
  droppedTurns: number;
}

function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimateContentBlockTokens(block: LlmContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTextTokens(block.text);
    case "image":
      return IMAGE_TOKEN_ESTIMATE;
    case "tool_use":
      return estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.input));
    case "tool_result":
      if (typeof block.content === "string") {
        return estimateTextTokens(block.content);
      }
      return block.content.reduce((sum, item) => sum + estimateContentBlockTokens(item), 0);
  }
}

function estimateMessageTokens(msg: LlmMessage): number {
  return (
    4 +
    msg.content.reduce((sum, block) => sum + estimateContentBlockTokens(block), 0)
  );
}

/**
 * Estimate token count for plain text, message arrays, system blocks, or a full request payload.
 */
export function estimateTokens(
  input:
    | string
    | LlmSystemBlock[]
    | LlmMessage[]
    | {
        systemBlocks?: LlmSystemBlock[];
        tools?: LlmToolDefinition[];
        messages?: LlmMessage[];
      },
): number {
  if (typeof input === "string") {
    return estimateTextTokens(input);
  }

  if (Array.isArray(input)) {
    let total = 0;
    for (const item of input) {
      if ("role" in item) {
        total += estimateMessageTokens(item);
      } else {
        total += estimateTextTokens(item.text);
      }
    }
    return total;
  }

  let total = 0;
  for (const block of input.systemBlocks ?? []) {
    total += estimateTextTokens(block.text);
  }
  for (const tool of input.tools ?? []) {
    total += estimateTextTokens(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }),
    );
  }
  for (const msg of input.messages ?? []) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateLine(text: string, maxLen: number): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
}

function isSnapshot(value: Snapshot | ContextToolResult): value is Snapshot {
  return "url" in value && "elements" in value && Array.isArray(value.elements);
}

function formatHostPath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return "unknown";
  try {
    const parsed = new URL(trimmed);
    const pathPart =
      parsed.pathname.length > 48
        ? `${parsed.pathname.slice(0, 45)}...`
        : parsed.pathname;
    if (parsed.host.length > 0) {
      return `${parsed.host}${pathPart}`;
    }
    return truncateLine(trimmed, 60);
  } catch {
    return truncateLine(trimmed, 60);
  }
}

/**
 * Format a `look` snapshot or tool result as a concise one-line stub (e.g. `look: host/path, N controls`).
 */
export function formatLookStub(input: Snapshot | ContextToolResult): string {
  const snapshot = isSnapshot(input) ? input : input.snapshot;
  if (snapshot) {
    return `look: ${formatHostPath(snapshot.url)}, ${snapshot.elements.length} controls`;
  }

  const result = input as ContextToolResult;
  if (result.isError) {
    return `look: error (${truncateLine(result.resultText || "failed", 80)})`;
  }
  return `look: ${truncateLine(result.resultText || "no snapshot", 80)}`;
}

function formatToolStub(
  call: ContextToolCall,
  result: ContextToolResult | undefined,
): string {
  if (!result) {
    return `${call.name}: (outcome unknown)`;
  }
  if (isObserveTool(call.name) || isObserveTool(result.toolName)) {
    return formatLookStub(result);
  }
  if (result.toolName === "read_page") return readPageStub(result.resultText, result.isError === true);
  const errorPrefix = result.isError ? "error: " : "";
  // An act's stub keeps its outcome lines, not its page view, with addresses as paths.
  const cut = result.resultText.indexOf(ACT_PAGE_VIEW_MARKER);
  const outcomeText = (cut >= 0 ? result.resultText.slice(0, cut) : result.resultText).replace(
    /\bhttps?:\/\/[^\s/"]+(?=\/)/g,
    "",
  );
  const summary = truncateLine(outcomeText || "ok", 100);
  return `${call.name}: ${errorPrefix}${summary}`;
}

/** A run_script's primitives as stubs with their ids, so `finish` can cite them. */
function withChildStubs(text: string, children: ContextToolResult[] | undefined): string {
  if (!children || children.length === 0) return text;
  const lines = children.map(
    (r) => `- [toolCallId: ${r.toolCallId}] ${formatToolStub({ id: r.toolCallId, name: r.toolName, input: {} }, r)}`,
  );
  return `${text}\nCalls this script made:\n${lines.join("\n")}`;
}

function formatFullLookText(result: ContextToolResult): string {
  const snapshot = result.snapshot;
  if (!snapshot) {
    return result.resultText.trim().length > 0
      ? result.resultText
      : "(empty look result)";
  }

  // The screenshot line describes the image actually attached, which may be on the result.
  const screenshotBase64 = snapshot.screenshotBase64 ?? result.screenshotBase64;
  const lines = formatSnapshotText(
    screenshotBase64 ? { ...snapshot, screenshotBase64 } : snapshot,
  ).split("\n");

  if (snapshot.elements.length === 0) {
    const header = lines.indexOf("Elements (0):");
    if (header >= 0) lines.splice(header + 1, 0, "- (none)");
  }

  const hasPageText = !!snapshot.pageText && snapshot.pageText.trim().length > 0;
  if (
    !hasPageText &&
    snapshot.elements.length === 0 &&
    result.resultText.trim().length > 0
  ) {
    lines.push(result.resultText.trim());
  }

  return lines.join("\n");
}

function findNewestLookLocation(
  turns: ContextTurn[],
): { turnIndex: number; toolCallId: string } | null {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    for (let i = turn.toolCalls.length - 1; i >= 0; i -= 1) {
      const call = turn.toolCalls[i];
      const result = turn.toolResults.find((r) => r.toolCallId === call.id);
      if (isObserveTool(call.name) || (result?.resultText.includes(ACT_PAGE_VIEW_MARKER) ?? false)) {
        return { turnIndex: t, toolCallId: call.id };
      }
    }
  }
  return null;
}

function appendOrMergeMessage(
  messages: LlmMessage[],
  role: "user" | "assistant",
  blocks: LlmContentBlock[],
): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (last && last.role === role) {
    last.content.push(...blocks);
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

/** Every tool result the model reads starts with its id, so `finish` can cite it. */
function withToolCallId(block: LlmContentBlock, id: string): LlmContentBlock {
  if (block.type !== "tool_result") return block;
  const head = `[toolCallId: ${id}]`;
  if (typeof block.content === "string") {
    return { ...block, content: `${head}\n${block.content}` };
  }
  const [first, ...rest] = block.content;
  if (first && first.type === "text") {
    return { ...block, content: [{ ...first, text: `${head}\n${first.text}` }, ...rest] };
  }
  return { ...block, content: [{ type: "text", text: head }, ...block.content] };
}

function buildFullToolResultBlock(
  call: ContextToolCall,
  result: ContextToolResult | undefined,
  isNewestLook: boolean,
): LlmContentBlock {
  return withToolCallId(buildToolResultBlockBody(call, result, isNewestLook), call.id);
}

function buildToolResultBlockBody(
  call: ContextToolCall,
  result: ContextToolResult | undefined,
  isNewestLook: boolean,
): LlmContentBlock {
  if (!result) {
    return {
      type: "tool_result",
      toolUseId: call.id,
      content: "(outcome unknown)",
      isError: true,
    };
  }

  if (isObserveTool(call.name)) {
    if (!isNewestLook) {
      return {
        type: "tool_result",
        toolUseId: call.id,
        content: formatLookStub(result),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
      };
    }

    const text = formatFullLookText(result);
    const hasSensitive = result.snapshot?.hasSensitiveValue === true;
    const base64Data = !hasSensitive
      ? (result.screenshotBase64 ?? result.snapshot?.screenshotBase64)
      : undefined;

    if (base64Data && base64Data.length > 0) {
      return {
        type: "tool_result",
        toolUseId: call.id,
        content: [
          { type: "text", text },
          {
            type: "image",
            mediaType: result.screenshotMediaType ?? "image/png",
            base64Data,
          },
        ],
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
      };
    }

    return {
      type: "tool_result",
      toolUseId: call.id,
      content: text,
      ...(result.isError !== undefined ? { isError: result.isError } : {}),
    };
  }

  // An act's page view stays only while no later look or act shows the page.
  const cut = result.resultText.indexOf(ACT_PAGE_VIEW_MARKER);
  const ownText =
    cut >= 0 && !isNewestLook
      ? `${result.resultText.slice(0, cut)}\n(page view left out: a newer one shows the page)`
      : result.resultText;
  const text = withChildStubs(ownText, call.children);
  return {
    type: "tool_result",
    toolUseId: call.id,
    content: text.length > 0 ? text : "ok",
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  };
}

function assembleMessages(
  input: BuildContextInput,
  dropFrontCount: number,
  keptCount: number,
): LlmMessage[] {
  const messages: LlmMessage[] = [];

  // Part 2: the first user message. What repeats from turn to turn of a task comes first (the
  // previous task's summary, the retrieved memory) and ends in a cache mark, so every turn after
  // the first reads it from the prompt cache. The checkpoint changes each turn and follows it.
  const initialUserBlocks: LlmContentBlock[] = [];
  if (input.previousTaskSummary && input.previousTaskSummary.trim().length > 0) {
    initialUserBlocks.push({
      type: "text",
      text: `[Previous task summary]\n${input.previousTaskSummary.trim()}`,
    });
  }
  if (input.retrievedMemoryText && input.retrievedMemoryText.trim().length > 0) {
    initialUserBlocks.push({
      type: "text",
      text: `[Memory notes (advisory)]\n${input.retrievedMemoryText.trim()}`,
    });
  }
  const lastStable = initialUserBlocks[initialUserBlocks.length - 1];
  if (lastStable?.type === "text") lastStable.cache = true;
  initialUserBlocks.push({
    type: "text",
    text: renderCheckpointText(input.checkpoint),
  });
  if (dropFrontCount > 0) {
    initialUserBlocks.push({
      type: "text",
      text: `[Earlier turns omitted due to context budget: ${dropFrontCount}]`,
    });
  }
  appendOrMergeMessage(messages, "user", initialUserBlocks);

  // Part 3: Trimmed conversation.
  const activeTurns = input.turns.slice(dropFrontCount);
  const keptStartIndex = Math.max(0, activeTurns.length - keptCount);
  const newestLook = findNewestLookLocation(activeTurns);

  for (let idx = 0; idx < activeTurns.length; idx += 1) {
    const turn = activeTurns[idx];
    const ownerBlocks: LlmContentBlock[] = (turn.ownerMessages ?? [])
      .map((m) => m.trim())
      .filter((m) => m.length > 0)
      .map((m) => ({ type: "text", text: `[Owner message]\n${m}` }));
    appendOrMergeMessage(messages, "user", ownerBlocks);

    const resultsByCallId = new Map<string, ContextToolResult>();
    for (const res of turn.toolResults) {
      resultsByCallId.set(res.toolCallId, res);
    }

    if (idx < keptStartIndex) {
      const callNames = turn.toolCalls.map((c) => c.name).join(", ");
      const assistantSummary =
        turn.assistantText.trim().length > 0
          ? turn.assistantText.trim()
          : callNames.length > 0
            ? `(called ${callNames})`
            : "(no output)";
      appendOrMergeMessage(messages, "assistant", [
        { type: "text", text: assistantSummary },
      ]);

      if (turn.toolCalls.length > 0) {
        const stubLines = turn.toolCalls.map((call) =>
          formatToolStub(call, resultsByCallId.get(call.id)),
        );
        appendOrMergeMessage(messages, "user", [
          {
            type: "text",
            text: `[Compacted tool results]\n${stubLines.join("\n")}`,
          },
        ]);
      }
    } else {
      const assistantBlocks: LlmContentBlock[] = [];
      if (turn.assistantText.trim().length > 0) {
        assistantBlocks.push({ type: "text", text: turn.assistantText });
      }
      for (const call of turn.toolCalls) {
        assistantBlocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.input,
        });
      }
      if (assistantBlocks.length === 0) {
        assistantBlocks.push({ type: "text", text: "(no output)" });
      }
      appendOrMergeMessage(messages, "assistant", assistantBlocks);

      if (turn.toolCalls.length > 0) {
        const resultBlocks = turn.toolCalls.map((call) =>
          buildFullToolResultBlock(
            call,
            resultsByCallId.get(call.id),
            newestLook !== null &&
              newestLook.turnIndex === idx &&
              newestLook.toolCallId === call.id,
          ),
        );
        appendOrMergeMessage(messages, "user", resultBlocks);
      }
    }
  }

  // Part 4: Pending owner steering messages and the owner's local time, attached to the newest user turn.
  const trailingUserBlocks: LlmContentBlock[] = [];
  for (const msg of input.pendingOwnerMessages ?? []) {
    const trimmed = msg.trim();
    if (trimmed.length > 0) {
      trailingUserBlocks.push({
        type: "text",
        text: `[Owner message]\n${trimmed}`,
      });
    }
  }
  if (input.now) {
    trailingUserBlocks.push({ type: "text", text: `[Now] ${input.now}, the owner's local time.` });
  }

  if (trailingUserBlocks.length > 0) {
    appendOrMergeMessage(messages, "user", trailingUserBlocks);
  } else if (messages[messages.length - 1]?.role === "assistant") {
    appendOrMergeMessage(messages, "user", [{ type: "text", text: "Continue." }]);
  }

  return messages;
}

/**
 * Build the 4-part prompt-cached LLM context according to §7:
 * 1. Cached front part (`systemBlocks` + `RUNNER_TOOLS`), invariant across turns
 * 2. The task's own cached part (previous task summary, advisory retrieved memory), the same
 *    from turn to turn unless retrieval changes, then the code-owned `Checkpoint` as text
 * 3. Trimmed conversation (newest `look` full; older `look`s and turns compacted)
 * 4. Pending owner messages and the owner's local time on the newest user turn
 */
export function buildLlmContext(input: BuildContextInput): BuildContextOutput {
  const systemText = (input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT).trim();
  const personaText = input.stablePersonaText?.trim();
  const stablePersonaBlockText =
    personaText && personaText.length > 0
      ? personaText
      : "Owner profile: (none recorded)";

  const systemBlocks: LlmSystemBlock[] = [
    { text: systemText, cache: true },
    { text: stablePersonaBlockText, cache: true },
  ];
  const tools: LlmToolDefinition[] = input.tools ?? RUNNER_TOOLS;

  const requestedFullTurns = Math.max(
    0,
    input.fullTurnsKept ?? DEFAULT_FULL_TURNS_KEPT,
  );
  const tokenBudget = Math.max(
    256,
    input.contextTokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET,
  );

  let keptCount = Math.min(requestedFullTurns, input.turns.length);
  let dropFrontCount = 0;

  let messages = assembleMessages(input, dropFrontCount, keptCount);
  let estimatedTokens = estimateTokens({ systemBlocks, tools, messages });

  while (estimatedTokens > tokenBudget) {
    if (keptCount > 0) {
      keptCount -= 1;
    } else if (dropFrontCount < Math.max(0, input.turns.length - 1)) {
      dropFrontCount += 1;
    } else {
      break;
    }

    messages = assembleMessages(input, dropFrontCount, keptCount);
    estimatedTokens = estimateTokens({ systemBlocks, tools, messages });
  }

  const remainingTurns = input.turns.length - dropFrontCount;
  const compactedTurns = Math.max(0, remainingTurns - keptCount);

  return {
    systemBlocks,
    tools,
    messages,
    estimatedTokens,
    fullTurnsKept: keptCount,
    compactedTurns,
    droppedTurns: dropFrontCount,
  };
}
