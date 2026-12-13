import { describe, expect, it } from "vitest";
import type { LlmContentBlock, LlmMessage } from "../src/adapters/llm/Llm";
import type { Snapshot } from "../src/model/types";
import {
  addCheckedItem,
  addCriterion,
  clearInflightStep,
  createInitialCheckpoint,
  incrementFinishRejections,
  renderCheckpointText,
  setInflightStep,
  setNextIntention,
} from "../src/runner/checkpoint";
import {
  buildLlmContext,
  estimateTokens,
  formatLookStub,
  type ContextTurn,
} from "../src/runner/contextBuilder";
import { DEFAULT_SYSTEM_PROMPT, RUNNER_TOOLS } from "../src/runner/tools";

function makeSnapshot(
  url: string,
  controlCount: number,
  opts: Partial<Snapshot> = {},
): Snapshot {
  const elements = Array.from({ length: controlCount }, (_, i) => ({
    ref: `e${i + 1}`,
    role: i % 2 === 0 ? "button" : "textbox",
    name: `Control ${i + 1}`,
  }));
  return {
    url,
    title: `Page for ${url}`,
    elements,
    pageText: `Visible body text for ${url}`,
    ...opts,
  };
}

function makeLookTurn(
  turn: number,
  url: string,
  controlCount: number,
  opts: {
    snapshot?: Partial<Snapshot>;
    screenshotBase64?: string;
    assistantText?: string;
    ownerMessages?: string[];
  } = {},
): ContextTurn {
  const callId = `call_look_${turn}`;
  const snapshot = makeSnapshot(url, controlCount, opts.snapshot);
  return {
    turn,
    ownerMessages: opts.ownerMessages,
    assistantText: opts.assistantText ?? `Inspecting ${url} on turn ${turn}.`,
    toolCalls: [{ id: callId, name: "look", input: {} }],
    toolResults: [
      {
        toolCallId: callId,
        toolName: "look",
        resultText: `Looked at ${url}`,
        snapshot,
        screenshotBase64: opts.screenshotBase64,
      },
    ],
  };
}

function extractText(msg: LlmMessage): string {
  return msg.content
    .map((block: LlmContentBlock) => {
      if (block.type === "text") return block.text;
      if (block.type === "tool_use") return `${block.name}:${JSON.stringify(block.input)}`;
      if (block.type === "tool_result") {
        if (typeof block.content === "string") return block.content;
        return block.content
          .map((sub) => (sub.type === "text" ? sub.text : `[image:${sub.mediaType}]`))
          .join("\n");
      }
      return `[image:${block.mediaType}]`;
    })
    .join("\n");
}

describe("checkpoint manager", () => {
  it("enforces additive-only criteria without removing or loosening existing entries", () => {
    const cp0 = createInitialCheckpoint("  Buy one Grade-A cricket bat  ");
    expect(cp0.goal).toBe("Buy one Grade-A cricket bat");
    expect(cp0.criteria).toEqual([]);
    expect(cp0.checked).toEqual([]);
    expect(cp0.inflightStep).toBeNull();
    expect(cp0.finishRejections).toBe(0);

    const r1 = addCriterion(cp0, "  Grade-A bat under $200  ");
    expect(r1.added).toBe(true);
    expect(r1.checkpoint.criteria).toEqual(["Grade-A bat under $200"]);

    // Case-insensitive duplicate and blank inputs are ignored
    const rDup = addCriterion(r1.checkpoint, "grade-a bat under $200");
    expect(rDup.added).toBe(false);
    expect(rDup.checkpoint.criteria).toEqual(["Grade-A bat under $200"]);

    const rEmpty = addCriterion(r1.checkpoint, "   ");
    expect(rEmpty.added).toBe(false);
    expect(rEmpty.checkpoint.criteria).toEqual(["Grade-A bat under $200"]);

    const r2 = addCriterion(r1.checkpoint, "Ship to office address");
    expect(r2.added).toBe(true);
    expect(r2.checkpoint.criteria).toEqual([
      "Grade-A bat under $200",
      "Ship to office address",
    ]);
    // Original checkpoint remained immutable
    expect(cp0.criteria).toEqual([]);
    expect(r1.checkpoint.criteria).toEqual(["Grade-A bat under $200"]);
  });

  it("enforces append-only checked items and skips exact (item, result) duplicates", () => {
    const t1 = new Date("2026-12-01T10:00:00.000Z");
    const t2 = new Date("2026-12-01T10:01:00.000Z");
    const cp0 = createInitialCheckpoint("Find cheapest nonstop flight");

    const c1 = addCheckedItem(cp0, "Flight AA100", "$420, 1 stop", t1);
    expect(c1.added).toBe(true);
    expect(c1.checkpoint.checked).toEqual([
      { item: "Flight AA100", result: "$420, 1 stop", addedAt: t1.toISOString() },
    ]);

    // Exact (item, result) duplicate is skipped
    const cDup = addCheckedItem(c1.checkpoint, " Flight AA100 ", " $420, 1 stop ", t2);
    expect(cDup.added).toBe(false);
    expect(cDup.checkpoint.checked).toHaveLength(1);

    // Blank item is ignored
    const cBlank = addCheckedItem(c1.checkpoint, "   ", "anything", t2);
    expect(cBlank.added).toBe(false);

    // Distinct item or new observation is appended, never overwriting earlier items
    const c2 = addCheckedItem(c1.checkpoint, "Flight DL200", "$390, nonstop", t2);
    expect(c2.added).toBe(true);
    expect(c2.checkpoint.checked).toHaveLength(2);
    expect(c2.checkpoint.checked[0].item).toBe("Flight AA100");
    expect(c2.checkpoint.checked[1].item).toBe("Flight DL200");
  });

  it("updates next intention, inflight step, finish rejections, and renders structured text", () => {
    const t = new Date("2026-12-01T12:00:00.000Z");
    let cp = createInitialCheckpoint("Reserve aisle seat");
    cp = addCriterion(cp, "Aisle seat on flight 42").checkpoint;
    cp = addCheckedItem(cp, "Row 12", "Middle only", t).checkpoint;
    cp = setNextIntention(cp, "Check row 14");
    cp = setInflightStep(
      cp,
      { action: "click", role: "button", name: "Seat 14C" },
      "tc_99",
      t,
    );
    cp = incrementFinishRejections(cp);

    const rendered = renderCheckpointText(cp);
    expect(rendered).toContain("Goal: Reserve aisle seat");
    expect(rendered).toContain("- Aisle seat on flight 42");
    expect(rendered).toContain("- Row 12 => Middle only");
    expect(rendered).toContain("Next intention: Check row 14");
    expect(rendered).toContain("WARNING - Interrupted inflight step");
    expect(rendered).toContain("tc_99");
    expect(rendered).toContain("Rejected finish attempts: 1");

    const cleared = clearInflightStep(cp);
    expect(cleared.inflightStep).toBeNull();
    expect(renderCheckpointText(cleared)).not.toContain("Interrupted inflight step");
  });
});

describe("runner tool definitions", () => {
  it("defines the 16 runner tools with no pay or approve tool", () => {
    const names = RUNNER_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      "observe",
      "act",
      "reason",
      "reinforce",
      "recall",
      "ask_user",
      "hand_off",
      "web_search",
      "web_decide",
      "read_page",
      "run_helpers",
      "seek",
      "send_message",
      "compose",
      "run_script",
      "finish",
    ]);
    expect(names).toHaveLength(16);
    expect(names).not.toContain("pay");
    expect(names).not.toContain("approve");

    const finishTool = RUNNER_TOOLS[RUNNER_TOOLS.length - 1];
    expect(finishTool.name).toBe("finish");
    expect(finishTool.cache).toBe(true);
  });

  it("includes core safety and verification rules in DEFAULT_SYSTEM_PROMPT", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toContain("note");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("hand_off");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("advisory");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("toolCallId");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("finish");
  });

  it("act offers click_at and a scroll target", () => {
    const act = RUNNER_TOOLS.find((t) => t.name === "act")!;
    const steps = (act.inputSchema as any).properties.steps.items.anyOf as any[];
    const clickAt = steps.find((s) => s.properties.action.const === "click_at");
    expect(clickAt.required).toEqual(["action", "x", "y", "describe"]);
    expect(clickAt.additionalProperties).toBe(false);
    expect(clickAt.properties.x).toMatchObject({ type: "number", minimum: 0 });
    expect(clickAt.properties.y).toMatchObject({ type: "number", minimum: 0 });
    expect(clickAt.properties.describe).toMatchObject({ type: "string", minLength: 3 });
    const scroll = steps.find((s) => s.properties.action.const === "scroll");
    expect(scroll.required).toEqual(["action", "direction"]);
    expect(scroll.properties.target.anyOf).toHaveLength(2);
    for (const t of scroll.properties.target.anyOf) expect(t.additionalProperties).toBe(false);
    expect(DEFAULT_SYSTEM_PROMPT).toContain("click_at works only against the newest screenshot");
    expect(DEFAULT_SYSTEM_PROMPT).toContain(
      "9. When a look shows a pop-up, read it first; close it with its close button to get back to the page. When the screenshot shows something the text does not (seat maps, canvases, embedded frames), trust the screenshot: use `scroll` with a `target` to scroll the area you see, and `click_at` with the screenshot's pixel coordinates and a short `describe` only when there is no named element to click. click_at works only against the newest screenshot; after any action, look again first."
    );
    const look = RUNNER_TOOLS.find((t) => t.name === "observe")!;
    expect(look.description).toContain(
      "Open pop-ups are listed first. A screenshot is added automatically when the page shows something its text cannot (a pop-up, a canvas, an embedded frame, or a covered click)."
    );
    expect(act.description).toContain("click_at");
  });
});

describe("contextBuilder", () => {
  it("shows a run_script result in full with its primitives as stubs, not as tool results", () => {
    const cp = createInitialCheckpoint("Weather in Paris");
    const out = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      fullTurnsKept: 4,
      turns: [
        {
          turn: 1,
          assistantText: "",
          toolCalls: [
            {
              id: "script-1",
              name: "run_script",
              input: { code: "return 1", purpose: "weather" },
              children: [
                { toolCallId: "child-search", toolName: "web_search", resultText: "1. Paris weather" },
                { toolCallId: "child-observe", toolName: "observe", resultText: "Paris 18°C sunny" },
              ],
            },
          ],
          toolResults: [{ toolCallId: "script-1", toolName: "run_script", resultText: "run_script ok\nReturned: 18" }],
        },
      ],
    });
    const blocks = out.messages.flatMap((m) => m.content);
    const uses = blocks.filter((b) => b.type === "tool_use");
    const results = blocks.filter((b) => b.type === "tool_result");
    expect(uses.map((b) => (b as { id: string }).id)).toEqual(["script-1"]);
    expect(results).toHaveLength(1);
    const text = (results[0] as { content: string }).content;
    expect(text).toContain("Returned: 18");
    expect(text).toContain("- [toolCallId: child-search] web_search: 1. Paris weather");
    expect(text).toContain("- [toolCallId: child-observe] look: Paris 18°C sunny");
  });

  it("keeps systemBlocks and tools byte-identical across turns when checkpoint, turns, and memory change", () => {
    let cp1 = createInitialCheckpoint("Order coffee beans");
    const out1 = buildLlmContext({
      goal: cp1.goal,
      checkpoint: cp1,
      turns: [],
      stablePersonaText: "Name: Alex\nOffice: 100 Main St",
      retrievedMemoryText: "Rule: Check roast date before buying.",
    });

    let cp2 = addCriterion(cp1, "Medium roast, 1lb bag").checkpoint;
    cp2 = addCheckedItem(cp2, "Roast A", "Out of stock").checkpoint;
    cp2 = setNextIntention(cp2, "Check Roast B");

    const out2 = buildLlmContext({
      goal: cp2.goal,
      checkpoint: cp2,
      turns: [
        makeLookTurn(1, "https://coffee.example/search?q=beans", 25),
      ],
      stablePersonaText: "Name: Alex\nOffice: 100 Main St",
      retrievedMemoryText: "Pitfall: Site shows modal on first visit.",
      previousTaskSummary: "Earlier bought filters.",
      pendingOwnerMessages: ["Prefer whole bean if available"],
    });

    expect(out1.systemBlocks).toHaveLength(2);
    expect(out1.systemBlocks.every((b) => b.cache === true)).toBe(true);
    expect(JSON.stringify(out1.systemBlocks)).toBe(JSON.stringify(out2.systemBlocks));
    expect(JSON.stringify(out1.tools)).toBe(JSON.stringify(out2.tools));

    // Dynamic state must never leak into systemBlocks
    const sysText = out2.systemBlocks.map((b) => b.text).join("\n");
    expect(sysText).not.toContain("Medium roast, 1lb bag");
    expect(sysText).not.toContain("Out of stock");
    expect(sysText).not.toContain("Pitfall:");
    expect(sysText).not.toContain("coffee.example");
    expect(sysText).not.toContain("Prefer whole bean");
  });

  it("places the task's repeating part first with a cache mark, then the checkpoint, and supports steering", () => {
    let cp = createInitialCheckpoint("Book train ticket");
    cp = addCriterion(cp, "Morning train to Boston").checkpoint;

    const out = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns: [
        makeLookTurn(1, "https://rail.example/search", 12, {
          ownerMessages: ["Make sure it is refundable"],
        }),
      ],
      previousTaskSummary: "Previously checked bus schedules (too slow).",
      pendingOwnerMessages: ["Also check window seat"],
      retrievedMemoryText: "SiteFact: Refundable fare is column 2.",
    });

    // Strict user/assistant alternation starting with user
    expect(out.messages[0].role).toBe("user");
    for (let i = 1; i < out.messages.length; i += 1) {
      expect(out.messages[i].role).not.toBe(out.messages[i - 1].role);
    }

    const firstUserText = extractText(out.messages[0]);
    expect(firstUserText).toContain("[Previous task summary]");
    expect(firstUserText).toContain("Previously checked bus schedules");
    expect(firstUserText).toContain("[Checkpoint]");
    expect(firstUserText).toContain("Morning train to Boston");
    expect(firstUserText).toContain("Make sure it is refundable");

    const lastMsg = out.messages[out.messages.length - 1];
    expect(lastMsg.role).toBe("user");
    const lastUserText = extractText(lastMsg);
    expect(lastUserText).toContain("Also check window seat");
    expect(lastUserText).not.toContain("[Memory notes (advisory)]");

    // Previous summary, then memory (the cache mark), then the checkpoint.
    const first = out.messages[0].content;
    expect(first[0]).toMatchObject({ type: "text", text: expect.stringContaining("[Previous task summary]") });
    expect(first[0]).not.toHaveProperty("cache");
    expect(first[1]).toEqual({ type: "text", text: "[Memory notes (advisory)]\nSiteFact: Refundable fare is column 2.", cache: true });
    expect(first[2]).toMatchObject({ type: "text", text: expect.stringContaining("[Checkpoint]") });
    const marks = out.messages.flatMap((m) => m.content).filter((b) => b.type === "text" && b.cache === true);
    expect(marks).toHaveLength(1);
  });

  it("keeps the task's repeating part byte-identical from turn to turn, and marks nothing when there is none", () => {
    const cp1 = createInitialCheckpoint("Book train ticket");
    const cp2 = setNextIntention(addCheckedItem(cp1, "07:10 train", "sold out").checkpoint, "Check the 08:05");
    const shared = { previousTaskSummary: "Previously checked bus schedules.", retrievedMemoryText: "SiteFact: Refundable fare is column 2." };
    const turn1 = buildLlmContext({ goal: cp1.goal, checkpoint: cp1, turns: [], ...shared, now: "Mon 09:00" });
    const turn2 = buildLlmContext({ goal: cp2.goal, checkpoint: cp2, turns: [makeLookTurn(1, "https://rail.example/search", 12)], ...shared, now: "Mon 09:01" });
    expect(JSON.stringify(turn2.messages[0].content.slice(0, 2))).toBe(JSON.stringify(turn1.messages[0].content.slice(0, 2)));
    expect(turn1.messages[0].content[1]).toMatchObject({ cache: true });

    const onlySummary = buildLlmContext({ goal: cp1.goal, checkpoint: cp1, turns: [], previousTaskSummary: "Earlier bought filters." });
    expect(onlySummary.messages[0].content[0]).toMatchObject({ cache: true });
    const bare = buildLlmContext({ goal: cp1.goal, checkpoint: cp1, turns: [] });
    expect(bare.messages.flatMap((m) => m.content).some((b) => b.type === "text" && b.cache === true)).toBe(false);
  });

  it("keeps only the newest look in full (with screenshot only if !hasSensitiveValue) and stubs all older looks", () => {
    const cp = createInitialCheckpoint("Compare seats");
    const turns: ContextTurn[] = [
      makeLookTurn(1, "https://fandango.com/movies/123", 212, {
        screenshotBase64: "OLD_SCREENSHOT_BASE64",
      }),
      makeLookTurn(2, "https://fandango.com/seats/456", 45, {
        screenshotBase64: "NEW_SCREENSHOT_BASE64",
      }),
    ];

    const out = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns,
      fullTurnsKept: 4,
    });

    // Turn 1's look (even inside fullTurnsKept) must be a 1-line stub without elements/pageText/image
    const turn1ResultMsg = out.messages[2];
    expect(turn1ResultMsg.role).toBe("user");
    const turn1Block = turn1ResultMsg.content[0];
    expect(turn1Block.type).toBe("tool_result");
    if (turn1Block.type === "tool_result") {
      expect(turn1Block.content).toBe("[toolCallId: call_look_1]\nlook: fandango.com/movies/123, 212 controls");
    }

    // Turn 2's look (newest) must contain full elements, pageText, and image
    const turn2ResultMsg = out.messages[4];
    expect(turn2ResultMsg.role).toBe("user");
    const turn2Block = turn2ResultMsg.content[0];
    expect(turn2Block.type).toBe("tool_result");
    if (turn2Block.type === "tool_result") {
      expect(Array.isArray(turn2Block.content)).toBe(true);
      if (Array.isArray(turn2Block.content)) {
        const textPart = turn2Block.content.find((b) => b.type === "text");
        const imagePart = turn2Block.content.find((b) => b.type === "image");
        expect(textPart?.type === "text" && textPart.text).toContain("Elements (45):");
        expect(textPart?.type === "text" && textPart.text).toContain("Visible body text for https://fandango.com/seats/456");
        expect(imagePart).toEqual({
          type: "image",
          mediaType: "image/png",
          base64Data: "NEW_SCREENSHOT_BASE64",
        });
      }
    }

    // Sensitive snapshot omits screenshot even on newest look
    const sensitiveOut = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns: [
        makeLookTurn(1, "https://bank.example/checkout", 8, {
          snapshot: {
            hasSensitiveValue: true,
            redactedFields: ["cardNumber"],
            screenshotBase64: "SHOULD_NOT_BE_SENT",
          },
          screenshotBase64: "SHOULD_NOT_BE_SENT",
        }),
      ],
    });
    const serialized = JSON.stringify(sensitiveOut.messages);
    expect(serialized).not.toContain("SHOULD_NOT_BE_SENT");
    expect(serialized).toContain("Sensitive fields redacted: cardNumber");
  });

  it("compacts older turns beyond fullTurnsKept into assistant text plus 1-line tool stubs", () => {
    const cp = createInitialCheckpoint("Check 6 products");
    const turns: ContextTurn[] = Array.from({ length: 6 }, (_, i) =>
      makeLookTurn(i + 1, `https://shop.example/item/${i + 1}`, 10 + i),
    );

    const out = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns,
      fullTurnsKept: 4,
    });

    expect(out.fullTurnsKept).toBe(4);
    expect(out.compactedTurns).toBe(2);
    expect(out.droppedTurns).toBe(0);

    // Turns 1 and 2 are compacted (assistant text + stub text, no tool_use blocks)
    const msgTurn1Assistant = out.messages[1];
    expect(msgTurn1Assistant.role).toBe("assistant");
    expect(msgTurn1Assistant.content.some((b) => b.type === "tool_use")).toBe(false);
    expect(extractText(msgTurn1Assistant)).toContain("Inspecting https://shop.example/item/1 on turn 1.");

    const msgTurn1User = out.messages[2];
    expect(msgTurn1User.role).toBe("user");
    expect(extractText(msgTurn1User)).toContain("look: shop.example/item/1, 10 controls");

    // Turn 3 (index 2) is in fullTurnsKept and has a tool_use block
    const msgTurn3Assistant = out.messages[5];
    expect(msgTurn3Assistant.role).toBe("assistant");
    expect(msgTurn3Assistant.content.some((b) => b.type === "tool_use")).toBe(true);

    // Every tool_use block in a kept turn has a matching tool_result in the following user message
    for (let i = 0; i < out.messages.length; i += 1) {
      const msg = out.messages[i];
      if (msg.role === "assistant") {
        const toolUses = msg.content.filter((b) => b.type === "tool_use");
        if (toolUses.length > 0) {
          const next = out.messages[i + 1];
          expect(next?.role).toBe("user");
          const resultIds = new Set(
            next.content
              .filter((b) => b.type === "tool_result")
              .map((b) => (b.type === "tool_result" ? b.toolUseId : "")),
          );
          for (const tu of toolUses) {
            if (tu.type === "tool_use") {
              expect(resultIds.has(tu.id)).toBe(true);
            }
          }
        }
      }
    }
  });

  it("enforces contextTokenBudget via progressive compaction", () => {
    const cp = createInitialCheckpoint("Long multi-step research");
    const bigPayload = "X".repeat(2000);
    const turns: ContextTurn[] = Array.from({ length: 6 }, (_, i) => ({
      turn: i + 1,
      assistantText: `Step ${i + 1}: checking candidate ${i + 1}.`,
      toolCalls: [
        {
          id: `call_act_${i + 1}`,
          name: "act",
          input: {
            steps: [{ action: "click", role: "button", name: `Item ${i + 1}` }],
          },
        },
      ],
      toolResults: [
        {
          toolCallId: `call_act_${i + 1}`,
          toolName: "act",
          resultText: `Outcome ${i + 1}: ${bigPayload}`,
        },
      ],
    }));

    const unconstrained = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns,
      fullTurnsKept: 4,
      contextTokenBudget: 100_000,
    });
    expect(unconstrained.fullTurnsKept).toBe(4);
    expect(unconstrained.estimatedTokens).toBeGreaterThan(3_500);

    // Tighter budget forces collapsing full turns progressively
    // Measured above the fixed front (system prompt + tools), so prompt growth keeps the same room for turns.
    const front = estimateTokens({ systemBlocks: unconstrained.systemBlocks, tools: unconstrained.tools });
    const tightBudget = front + 400;
    const constrained = buildLlmContext({
      goal: cp.goal,
      checkpoint: cp,
      turns,
      fullTurnsKept: 4,
      contextTokenBudget: tightBudget,
    });

    expect(constrained.fullTurnsKept).toBeLessThan(4);
    expect(constrained.compactedTurns).toBeGreaterThan(2);
    expect(constrained.estimatedTokens).toBeLessThanOrEqual(tightBudget);
    expect(estimateTokens(constrained)).toBe(constrained.estimatedTokens);
  });

  it("formats look stubs concisely for snapshots and error results", () => {
    expect(formatLookStub(makeSnapshot("https://example.com/flights/search", 42))).toBe(
      "look: example.com/flights/search, 42 controls",
    );
    expect(
      formatLookStub({
        toolCallId: "c1",
        toolName: "look",
        resultText: "Navigation timed out\nwaiting for selector",
        isError: true,
      }),
    ).toBe("look: error (Navigation timed out waiting for selector)");
  });
});
