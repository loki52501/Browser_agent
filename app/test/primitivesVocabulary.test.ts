import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse } from "../src/adapters/llm/Llm";
import type { Step } from "../src/model/types";
import { buildCommand } from "../src/adapters/engine/agentBrowser";
import { formatStepSummary } from "../src/runner/checkpoint";
import { canonicalToolName, isObserveTool } from "../src/runner/primitives/toolNames";
import { TaskRunner } from "../src/runner/taskRunner";
import { RUNNER_TOOLS } from "../src/runner/tools";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

function findToolCallId(req: LlmCallRequest, toolName: string): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i];
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.name === toolName) return block.id;
    }
  }
  throw new Error(`No tool_use found for "${toolName}"`);
}

function finishCiting(toolName: string, criterion: string, quote: string) {
  return (req: LlmCallRequest): LlmCallResponse => ({
    contentBlocks: [],
    text: "",
    toolUses: [
      {
        id: randomUUID(),
        name: "finish",
        input: {
          status: "done",
          summary: `Found ${quote}.`,
          evidence: [{ criterion, toolCallId: findToolCallId(req, toolName), quote }],
        },
      },
    ],
    stopReason: "tool_use",
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "claude-sonnet-4-5",
  });
}

function setup() {
  const store = new FakeStore();
  const shopUrl = "http://127.0.0.1:4100";
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/bats`,
    pages: {
      "/bats": {
        title: "Cricket Bats",
        elements: [{ ref: "e2", role: "button", name: "Add Grade-A Bat" }],
        pageText: "Grade-A Bat — $129.00 — In Stock",
      },
    },
  });
  const llm = new FakeLlm();
  const runner = new TaskRunner({ store, engine, llm, shopUrl, allowRealWeb: false });
  return { store, engine, llm, runner };
}

describe("primitive-era tool vocabulary", () => {
  it("advertises the primitive-era tools plus web search, decisions and helpers", () => {
    expect(RUNNER_TOOLS.map((t) => t.name)).toEqual([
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
  });

  it("offers no fixed sleep to the model", () => {
    const act = RUNNER_TOOLS.find((t) => t.name === "act")!;
    expect(JSON.stringify(act.inputSchema)).not.toContain('"const":"wait"');
    expect(JSON.stringify(act.inputSchema)).toContain('"wait_for"');
  });

  it("offers the new step kinds, each with an optional expect", () => {
    const act = RUNNER_TOOLS.find((t) => t.name === "act")!;
    const steps = (act.inputSchema as any).properties.steps.items.anyOf as any[];
    const kinds = steps.map((s) => s.properties.action.const);
    expect(kinds).toEqual(
      expect.arrayContaining(["click", "fill", "select", "navigate", "press", "scroll", "click_at", "back", "wait_for", "pick_date", "dialog", "route"])
    );
    for (const s of steps) {
      expect(s.properties.expect).toBeDefined();
      expect(s.required).not.toContain("expect");
    }
    const waitFor = steps.find((s) => s.properties.action.const === "wait_for");
    expect(waitFor.properties.seconds).toMatchObject({ maximum: 30 });
    const pickDate = steps.find((s) => s.properties.action.const === "pick_date");
    expect(pickDate.required).toEqual(["action", "role", "name", "date"]);
  });

  it("maps legacy tool names", () => {
    expect(canonicalToolName("look")).toBe("observe");
    expect(canonicalToolName("note")).toBe("reason");
    expect(canonicalToolName("run_skill")).toBe("act");
    expect(canonicalToolName("navigate")).toBe("act");
    expect(canonicalToolName("observe")).toBe("observe");
    expect(canonicalToolName("finish")).toBe("finish");
    expect(canonicalToolName("pay")).toBeNull();
    expect(isObserveTool("look") && isObserveTool("observe")).toBe(true);
    expect(isObserveTool("act")).toBe(false);
  });

  it("renders the new step kinds and keeps the legacy wait", () => {
    const steps: Step[] = [
      { action: "wait_for", text: "Seat map", seconds: 10 },
      { action: "pick_date", role: "textbox", name: "Date", date: "2026-12-18" },
      { action: "dialog", accept: false },
      { action: "route", skillId: "s1", params: { city: "Berkeley" } },
      { action: "wait", ms: 200 },
    ];
    expect(steps.map(formatStepSummary)).toEqual([
      'wait_for text "Seat map"',
      'pick_date 2026-12-18 in textbox "Date"',
      "dialog dismiss",
      "route s1",
      "wait 200ms",
    ]);
  });

  it("engine commands refuse the runner-expanded kinds", () => {
    expect(() => buildCommand({ action: "route", skillId: "s1", params: {} })).toThrow();
    expect(() => buildCommand({ action: "pick_date", role: "textbox", name: "Date", date: "2026-12-18" })).toThrow();
    expect(() => buildCommand({ action: "wait_for", text: "x" })).toThrow();
    expect(() => buildCommand({ action: "dialog", accept: true })).toThrow();
  });

  it("legacy tool names dispatch and render", async () => {
    const { store, llm, runner } = setup();
    const criterion = "Confirm Grade-A Bat price";
    llm.queueCall({
      toolUses: [
        { id: "legacy_look", name: "look", input: {} },
        { id: "legacy_note", name: "note", input: { kind: "criteria", text: criterion } },
      ],
    });
    llm.queueCall(finishCiting("look", criterion, "$129.00"));
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const res = await runner.submitMessage({ channel: "telegram", externalId: "m1", text: "Find the bat price" });
    await runner.waitForIdle();
    const taskId = (res as { taskId: string }).taskId;
    const task = await store.tasks.get(taskId);
    const calls = await store.toolCalls.listByTask(taskId);

    expect(calls.some((c) => c.resultText.includes("Unknown tool"))).toBe(false);
    expect(calls.find((c) => c.toolName === "look")).toMatchObject({ toolName: "look", isError: false });
    expect(calls.find((c) => c.toolName === "note")).toMatchObject({ toolName: "note", isError: false });
    expect(task?.checkpoint.criteria).toEqual([criterion]);
    expect(task?.status).toBe("done");
  });

  it("new tool names dispatch through the same handlers", async () => {
    const { store, llm, runner } = setup();
    const criterion = "Confirm Grade-A Bat price";
    llm.queueCall({
      toolUses: [
        { id: "new_observe", name: "observe", input: {} },
        { id: "new_reason", name: "reason", input: { kind: "criteria", text: criterion } },
      ],
    });
    llm.queueCall(finishCiting("observe", criterion, "$129.00"));
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const res = await runner.submitMessage({ channel: "telegram", externalId: "m2", text: "Find the bat price" });
    await runner.waitForIdle();
    const taskId = (res as { taskId: string }).taskId;
    const task = await store.tasks.get(taskId);
    const calls = await store.toolCalls.listByTask(taskId);

    expect(calls.find((c) => c.toolName === "observe")).toMatchObject({ toolName: "observe", isError: false });
    expect(calls.find((c) => c.toolName === "observe")!.resultText).toContain("$129.00");
    expect(calls.find((c) => c.toolName === "reason")).toMatchObject({ toolName: "reason", isError: false });
    expect(task?.checkpoint.criteria).toEqual([criterion]);
    expect(task?.status).toBe("done");
  });
});
