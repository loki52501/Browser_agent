import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmToolUse } from "../src/adapters/llm/Llm";
import type { PageElement } from "../src/model/types";
import { buildLlmContext, estimateTokens } from "../src/runner/contextBuilder";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, type ScriptedPage } from "./fakes";

const TOTAL_OPTIONS = 105;
const MATCHING_OPTION = "option-103";

function optionId(index1Based: number): string {
  return `option-${String(index1Based).padStart(3, "0")}`;
}

function findLatestLookResult(
  req: LlmCallRequest
): { toolCallId: string; text: string } | null {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i];
    if (msg.role !== "user") continue;
    for (let j = msg.content.length - 1; j >= 0; j -= 1) {
      const block = msg.content[j];
      if (block.type !== "tool_result") continue;
      const text =
        typeof block.content === "string"
          ? block.content
          : block.content
              .filter((c) => c.type === "text")
              .map((c) => c.text)
              .join("\n");
      if (text.includes("URL: http")) {
        return { toolCallId: block.toolUseId, text };
      }
    }
  }
  return null;
}

function parseCheckedFromCheckpoint(req: LlmCallRequest): Map<string, string> {
  const checked = new Map<string, string>();
  const firstUser = req.messages[0];
  if (!firstUser || firstUser.role !== "user") return checked;

  for (const block of firstUser.content) {
    if (block.type !== "text" || !block.text.includes("[Checkpoint]")) continue;
    for (const line of block.text.split(/\r?\n/)) {
      const match = line.match(/^- (option-\d{3})\s*=>\s*(.+)$/);
      if (match) {
        checked.set(match[1], match[2].trim());
      }
    }
  }
  return checked;
}

function hasCriteriaInCheckpoint(req: LlmCallRequest): boolean {
  const firstUser = req.messages[0];
  if (!firstUser || firstUser.role !== "user") return false;
  return firstUser.content.some(
    (b) =>
      b.type === "text" &&
      b.text.includes("[Checkpoint]") &&
      !b.text.includes("Criteria: (none recorded yet)")
  );
}

describe("§11 Long task (105 options)", () => {
  it(
    "checks 105 options without forgetting or revisiting any, while keeping prompt size within contextTokenBudget",
    { timeout: 30_000 },
    async () => {
    const store = new FakeStore();
    // 16,000 plus the run_script tool and rule (about 310 tokens of fixed prompt) and the
    // read_page tool and rule (174 tokens), the criteria and helper-count rules (171 tokens),
    // and the waitFor and still-loading lines in rules 8 and 18 and run_script (about 150 tokens).
    const contextTokenBudget = 17_150;
    await store.settings.update({
      maxTurns: 250,
      fullTurnsKept: 4,
      contextTokenBudget,
      memoryEnabled: false,
    });

    const shopUrl = "http://127.0.0.1:4100";
    const allOptions = Array.from({ length: TOTAL_OPTIONS }, (_, i) =>
      optionId(i + 1)
    );

    const catalogElements: PageElement[] = allOptions.map((id, idx) => ({
      ref: `opt_${idx + 1}`,
      role: "link",
      name: id,
    }));

    const pages: Record<string, ScriptedPage> = {
      "/catalog": {
        title: "Catalog (105 options)",
        elements: catalogElements,
        pageText: `Showing ${TOTAL_OPTIONS} options. Budget limit: $50.00, must be In stock.`,
      },
    };
    const transitions: Record<string, string> = {};

    for (let i = 1; i <= TOTAL_OPTIONS; i += 1) {
      const id = optionId(i);
      const isMatch = id === MATCHING_OPTION;
      const status = isMatch ? "In stock" : i % 2 === 0 ? "Out of stock" : "In stock";
      const price = isMatch ? "$29.00" : i % 2 === 0 ? "$39.00" : `$${60 + (i % 40)}.00`;
      const path = `/option/${id}`;

      pages[path] = {
        title: `Option ${id}`,
        elements: [{ ref: "back_link", role: "link", name: "Back to catalog" }],
        pageText: `${id}: ${status} | Price: ${price}`,
      };
      transitions[`/catalog|link|${id}`] = path;
      transitions[`${path}|link|Back to catalog`] = "/catalog";
    }

    const visitedOnClick: string[] = [];
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/catalog`,
      pages,
      transitions,
      stepHandler: (step) => {
        if (
          step.action === "click" &&
          step.role === "link" &&
          /^option-\d{3}$/.test(step.name)
        ) {
          visitedOnClick.push(step.name);
        }
        return { step, ok: true, status: "ok", ms: 1 };
      },
    });

    const criterion =
      "Check all 105 options and find the in-stock option under $50.00";
    const llm = new FakeLlm();

    // Scripted stateless LLM driven purely by [Checkpoint] + newest look in req.messages.
    for (let i = 0; i < 120; i += 1) {
      llm.queueCall((req) => {
        const estimated = estimateTokens({
          systemBlocks: req.systemBlocks,
          tools: req.tools,
          messages: req.messages,
        });
        expect(estimated).toBeLessThanOrEqual(contextTokenBudget);

        const checked = parseCheckedFromCheckpoint(req);
        const latestLook = findLatestLookResult(req);

        if (!hasCriteriaInCheckpoint(req) || !latestLook) {
          const toolUses: LlmToolUse[] = [
            {
              id: randomUUID(),
              name: "note",
              input: { kind: "criteria", text: criterion },
            },
            { id: randomUUID(), name: "look", input: {} },
          ];
          return {
            contentBlocks: [],
            text: "",
            toolUses,
            stopReason: "tool_use",
            usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
            durationMs: 1,
            model: "claude-sonnet-4-5",
          };
        }

        const optionMatch = latestLook.text.match(
          /(option-\d{3}):\s*(In stock|Out of stock)\s*\|\s*Price:\s*(\$\d+\.\d{2})/
        );

        if (optionMatch) {
          const [, currentId, stockStatus, priceStr] = optionMatch;

          // All 105 already recorded in checkpoint and currently viewing the matching option -> finish.
          if (checked.size === TOTAL_OPTIONS && currentId === MATCHING_OPTION) {
            return {
              contentBlocks: [],
              text: "",
              toolUses: [
                {
                  id: randomUUID(),
                  name: "finish",
                  input: {
                    status: "done",
                    summary: `Checked all ${TOTAL_OPTIONS} options; ${MATCHING_OPTION} is in stock at $29.00.`,
                    evidence: [
                      {
                        criterion,
                        toolCallId: latestLook.toolCallId,
                        quote: `${MATCHING_OPTION}: In stock | Price: $29.00`,
                      },
                    ],
                  },
                },
              ],
              stopReason: "tool_use",
              usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
              durationMs: 1,
              model: "claude-sonnet-4-5",
            };
          }

          const nextUnchecked = allOptions.find(
            (id) => id !== currentId && !checked.has(id)
          );
          const resultSummary = `${stockStatus} at ${priceStr}`;

          if (nextUnchecked) {
            return {
              contentBlocks: [],
              text: "",
              toolUses: [
                {
                  id: randomUUID(),
                  name: "note",
                  input: { kind: "checked", text: currentId, result: resultSummary },
                },
                {
                  id: randomUUID(),
                  name: "act",
                  input: {
                    steps: [{ action: "click", role: "link", name: "Back to catalog" }],
                  },
                },
                {
                  id: randomUUID(),
                  name: "act",
                  input: {
                    steps: [{ action: "click", role: "link", name: nextUnchecked }],
                  },
                },
                { id: randomUUID(), name: "look", input: {} },
              ],
              stopReason: "tool_use",
              usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
              durationMs: 1,
              model: "claude-sonnet-4-5",
            };
          }

          // Final option checked; navigate to the matching option and inspect it before finish.
          return {
            contentBlocks: [],
            text: "",
            toolUses: [
              {
                id: randomUUID(),
                name: "note",
                input: { kind: "checked", text: currentId, result: resultSummary },
              },
              {
                id: randomUUID(),
                name: "act",
                input: {
                  steps: [
                    { action: "navigate", url: `${shopUrl}/option/${MATCHING_OPTION}` },
                  ],
                },
              },
              { id: randomUUID(), name: "look", input: {} },
            ],
            stopReason: "tool_use",
            usage: { inputTokens: 120, outputTokens: 35, cacheReadTokens: 0, cacheWriteTokens: 0 },
            durationMs: 1,
            model: "claude-sonnet-4-5",
          };
        }

        // Currently on /catalog: visit the first unchecked option.
        const firstUnchecked = allOptions.find((id) => !checked.has(id))!;
        return {
          contentBlocks: [],
          text: "",
          toolUses: [
            {
              id: randomUUID(),
              name: "act",
              input: {
                steps: [{ action: "click", role: "link", name: firstUnchecked }],
              },
            },
            { id: randomUUID(), name: "look", input: {} },
          ],
          stopReason: "tool_use",
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
          durationMs: 1,
          model: "claude-sonnet-4-5",
        };
      });
    }

    llm.queueJsonData({
      verdict: "met",
      reason: "All 105 options checked and option-103 meets criteria ($29.00, In stock).",
    });

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    const started = await runner.submitMessage({
      channel: "telegram",
      text: criterion,
    });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    const finalTask = await store.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");
    expect(finalTask?.turnCount).toBeGreaterThanOrEqual(105);

    // Checkpoint checked list grew to >= 100 and never lost any items.
    expect(finalTask?.checkpoint.checked.length).toBe(TOTAL_OPTIONS);
    expect(finalTask?.checkpoint.checked.length).toBeGreaterThanOrEqual(100);

    // Zero options were visited or checked more than once.
    expect(visitedOnClick.length).toBe(TOTAL_OPTIONS);
    expect(new Set(visitedOnClick).size).toBe(TOTAL_OPTIONS);
    expect(new Set(finalTask?.checkpoint.checked.map((c) => c.item)).size).toBe(
      TOTAL_OPTIONS
    );

    // Every LLM turn stayed within contextTokenBudget, and buildLlmContext compacts/drops turns at 105+ turns.
    expect(llm.callRequests.length).toBeGreaterThanOrEqual(105);
    const toolCalls = await store.toolCalls.listByTask(taskId);
    const syntheticTurns = Array.from({ length: 108 }, (_, idx) => ({
      turn: idx + 1,
      assistantText: `Checked option-${String(Math.min(idx + 1, TOTAL_OPTIONS)).padStart(3, "0")}`,
      toolCalls: [
        {
          id: `tc-${idx + 1}`,
          name: "look",
          input: {},
        },
      ],
      toolResults: [
        {
          toolCallId: `tc-${idx + 1}`,
          toolName: "look",
          resultText: `URL: ${shopUrl}/option/option-${String(Math.min(idx + 1, TOTAL_OPTIONS)).padStart(3, "0")}`,
          snapshot: {
            url: `${shopUrl}/option/option-${String(Math.min(idx + 1, TOTAL_OPTIONS)).padStart(3, "0")}`,
            title: "Option",
            elements: [{ ref: "b1", role: "link", name: "Back to catalog" }],
            pageText: "Status details",
          },
        },
      ],
    }));
    const built = buildLlmContext({
      goal: finalTask!.goal,
      checkpoint: finalTask!.checkpoint,
      turns: syntheticTurns,
      fullTurnsKept: 4,
      contextTokenBudget,
    });
    expect(built.estimatedTokens).toBeLessThanOrEqual(contextTokenBudget);
    expect(built.compactedTurns).toBeGreaterThan(100);

    // Even under a tight budget at 105+ turns, buildLlmContext drops older turns to fit.
    const tightlyTrimmed = buildLlmContext({
      goal: finalTask!.goal,
      checkpoint: finalTask!.checkpoint,
      turns: syntheticTurns,
      fullTurnsKept: 4,
      contextTokenBudget: 8_750,
    });
    // The fixed part (system prompt and 13 tool definitions) is about 7k tokens (8,600 before the waitFor lines).
    expect(tightlyTrimmed.estimatedTokens).toBeLessThanOrEqual(8_750);
    expect(tightlyTrimmed.droppedTurns).toBeGreaterThan(0);
    expect(toolCalls.length).toBeGreaterThan(400);
  });
});
