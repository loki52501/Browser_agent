import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildReport } from "../scripts/monitor-report";
import type { LlmCallRequest, LlmCallResponse } from "../src/adapters/llm/Llm";
import { createMonitor } from "../src/monitor";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";

function reply(name: string, input: Record<string, unknown>): Partial<LlmCallResponse> {
  return { toolUses: [{ id: randomUUID(), name, input }], stopReason: "tool_use", model: "claude-opus-5-5", usage: { inputTokens: 1800, outputTokens: 90, cacheReadTokens: 9000, cacheWriteTokens: 300 } };
}

function helperModel(req: LlmCallRequest): LlmCallResponse {
  const toolUses = [{ id: randomUUID(), name: "report", input: { status: "done", report: req.messages.length ? "AMC 4:45p" : "" } }];
  return { contentBlocks: [], toolUses, text: "", stopReason: "tool_use", usage: { inputTokens: 700, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 }, durationMs: 2, model: "claude-haiku-5-5" };
}

/** A look-up with a helper and a script, through the fakes, recorded by a real monitor. */
async function replayedTask() {
  const store = new FakeStore();
  const monitor = createMonitor({ env: {}, store, codeVersion: "abc1234", settings: () => ({ plannerModel: "claude-opus-5-5" }) });
  const web = monitor.web(new FakeWebTools({ search: () => ({ results: [{ url: `${shopUrl}/`, title: "Showtimes", excerpts: ["AMC 4:45p"] }] }) }));
  const gate = new DeterministicGate({ shopUrl });
  const lead = new FakeLlm()
    .queueCall({
      ...reply("web_search", { queries: ["amc showtimes"] }),
      toolUses: [
        { id: randomUUID(), name: "web_search", input: { queries: ["amc showtimes"] } },
        { id: randomUUID(), name: "reason", input: { kind: "criteria", text: "Showtime" } },
      ],
    })
    .queueCall(reply("run_helpers", { helpers: [{ brief: "Check AMC" }] }))
    .queueCall(reply("run_script", { purpose: "Read two searches", code: `const [a, b] = await parallel(() => search(["a"]), () => search(["b"])); return a.text.length + b.text.length;` }))
    .queueCall(reply("observe", {}))
    .queueCall((req) => {
      const observe = [...req.messages].reverse().flatMap((m) => m.content).find((b) => b.type === "tool_use" && b.name === "observe");
      const id = observe && observe.type === "tool_use" ? observe.id : "";
      return { ...reply("finish", { status: "done", summary: "AMC has a 4:45p show.", evidence: [{ criterion: "Showtime", toolCallId: id, quote: "AMC 4:45p" }] }), contentBlocks: [], text: "", durationMs: 3 } as LlmCallResponse;
    })
    .queueJsonData({ verdict: "met", reason: "ok" });
  const runner = new TaskRunner({
    store,
    engine: monitor.engine(new FakeEngine({ initialUrl: `${shopUrl}/`, pages: { "/": { title: "Showtimes", elements: [], pageText: "AMC 4:45p" } } })),
    llm: monitor.llm(lead),
    shopUrl,
    allowRealWeb: false,
    gate,
    webTools: web,
    helpers: new ParallelHelperRunner({ llm: monitor.llm(new FakeLlm().queueCall(helperModel)), gate, webTools: web, makeEngine: () => monitor.engine(new FakeEngine()), screenshotDir: "/tmp", telemetry: monitor.telemetry }),
    telemetry: monitor.telemetry,
  });
  const started = await runner.submitMessage({ channel: "telegram", text: "Seats at AMC tonight?" });
  await runner.waitForIdle();
  await monitor.flush();
  await monitor.stop();
  return { store, taskId: (started as { taskId: string }).taskId };
}

describe("monitor:report", () => {
  it("prints a recorded task as a tree with totals that agree with its llm_calls and tool_calls rows", async () => {
    const { store, taskId } = await replayedTask();
    expect((await store.tasks.get(taskId))?.status).toBe("done");
    const report = await buildReport(store, "last");

    expect(report).toContain(`Trace ${taskId}  "Seats at AMC tonight?"`);
    expect(report).toMatch(/task Seats at AMC tonight\?/);
    expect(report).toMatch(/\n\s+[\d.]+s\s+helper helper 1 /);
    expect(report).toMatch(/\n\s+[\d.]+s\s+script Read two searches /);
    expect(report).toContain("code abc1234");
    expect(report).toMatch(/model calls in llm_calls .*: (\d+) rows, \1 spans: match/);
    expect(report).toMatch(/tool calls in tool_calls: (\d+) rows, \1 spans pointing at them: match/);
    expect(report).not.toContain("DIFFER");
    expect(await buildReport(store, taskId)).toBe(report);
  });

  it("explains a failed model call, which writes no llm_calls row", async () => {
    const { store, taskId } = await replayedTask();
    const rows = await store.llmCalls.listByTask(taskId);
    const spans = await store.telemetry.listSpans(taskId);
    const failed = { ...spans.find((s) => s.kind === "llm" && s.name === "loop")!, spanId: randomUUID(), status: "error" as const, error: "529 overloaded", tokens: null, costUsd: null };
    await store.telemetry.write({ spans: [failed], payloads: [], metrics: [] });

    const report = await buildReport(store, taskId);
    expect(report).toContain(`model calls in llm_calls (the lead's loop and finish check): ${rows.length} rows, ${rows.length} spans: match`);
    expect(report).toContain("1 failed lead model call (no row is written for a failed call)");
  });

  it("shows a task recorded before CATScan from its rows", async () => {
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({ conversationId: conv.id, channel: "panel", mode: "ai", goal: "Old task", status: "done", checkpoint: { goal: "Old task", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 } });
    const call = await store.llmCalls.append({ taskId: task.id, turn: 1, purpose: "loop", model: "claude-opus-5-5", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 900 });
    const script = await store.toolCalls.append({ taskId: task.id, llmCallId: call.id, turn: 1, toolName: "run_script", args: {}, resultText: "ok", isError: false, durationMs: 2000 });
    await store.toolCalls.append({ taskId: task.id, turn: 1, toolName: "web_search", args: {}, resultText: "r", isError: false, durationMs: 400, parentToolCallId: script.id });

    const report = await buildReport(store, task.id);
    expect(report).toContain("No spans recorded for this task");
    expect(report).toContain("    llm loop  claude-opus-5-5");
    expect(report).toContain("    tool run_script  2.0s\n      tool web_search  400ms");
  });
});
