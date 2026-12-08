import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import type { PageFacts, TargetFacts } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";
import { memoryTracer, treeLines } from "./monitorHarness";

const shopUrl = "http://127.0.0.1:4100";
const shots = path.join(os.tmpdir(), "catscan-test-shots");

const plainPage: PageFacts = { moneyInPlay: false, moneySignals: [] };
const adLink: TargetFacts = { kind: "link", formMethod: null, region: "ad", matchedName: true, href: `${shopUrl}/prize`, containerText: "Win a prize" };

let seq = 0;
function use(name: string, input: Record<string, unknown>): LlmToolUse {
  seq += 1;
  return { id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, name, input };
}

function turn(...toolUses: LlmToolUse[]): Partial<LlmCallResponse> {
  return { toolUses, stopReason: "tool_use", model: "claude-opus-5-5", usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 8000, cacheWriteTokens: 0 } };
}

function firstUserText(req: LlmCallRequest): string {
  const block = req.messages[0]?.content[0];
  return block && block.type === "text" ? block.text : "";
}

/** A helper's model: the AMC helper searches once, then each helper reports. */
function helperModel(req: LlmCallRequest): LlmCallResponse {
  const amc = firstUserText(req).includes("AMC");
  const toolUses = amc && req.messages.length === 1
    ? [{ id: `h-search-${req.messages.length}`, name: "web_search", input: { queries: ["amc metreon showtimes"] } }]
    : [{ id: `h-report-${amc ? "amc" : "regal"}`, name: "report", input: { status: "done", report: amc ? "AMC 4:45p" : "Regal 7:10p" } }];
  return {
    contentBlocks: toolUses.map((u) => ({ type: "tool_use" as const, ...u })),
    toolUses,
    text: "",
    stopReason: "tool_use",
    usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 3,
    model: "claude-haiku-5-5",
  };
}

function setup() {
  const m = memoryTracer();
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: {
      "/": { title: "Home", elements: [], pageText: "Start" },
      "/showtimes": {
        title: "Showtimes",
        elements: [
          { ref: "e1", role: "button", name: "Seat map" },
          { ref: "e2", role: "link", name: "Win a prize" },
        ],
        pageText: "AMC Metreon 4:45p. Regal 7:10p.",
      },
    },
    targetFacts: { "Win a prize": adLink },
    pageFacts: plainPage,
  });
  const web = m.web(
    new FakeWebTools({ search: ({ queries }) => ({ searchId: "s", results: [{ url: `${shopUrl}/showtimes`, title: queries[0], excerpts: ["AMC 4:45p"] }] }) })
  );
  const gate = new DeterministicGate({ shopUrl });
  const helperLlm = new FakeLlm().queueCall(helperModel).queueCall(helperModel).queueCall(helperModel);
  const helpers = new ParallelHelperRunner({
    llm: m.llm(helperLlm),
    gate,
    webTools: web,
    makeEngine: () => m.engine(new FakeEngine({ initialUrl: "about:blank" })),
    screenshotDir: shots,
    telemetry: m.tracer,
  });
  const lead = new FakeLlm();
  const runner = new TaskRunner({
    store,
    engine: m.engine(engine),
    llm: m.llm(lead),
    shopUrl,
    allowRealWeb: false,
    gate,
    webTools: web,
    helpers,
    screenshotDir: shots,
    telemetry: m.tracer,
  });
  return { m, store, lead, runner };
}

describe("the tools layer", () => {
  it("records a scripted run as one exact span tree, script calls under their script", async () => {
    const { m, store, lead, runner } = setup();
    lead
      .queueCall(turn(use("web_search", { queries: ["showtimes near berkeley"] }), use("reason", { kind: "criteria", text: "A theater with seats" })))
      .queueCall(turn(use("run_helpers", { helpers: [{ brief: "Check AMC Metreon" }, { brief: "Check Regal" }] })))
      .queueCall(
        turn(
          use("run_script", {
            purpose: "Compare two theaters",
            code: `const [a, b] = await parallel(() => search(["amc"]), () => search(["regal"]));
                   await open(a.data.urls[0]);
                   return { a: a.text.length, b: b.text.length };`,
          })
        )
      )
      .queueCall(turn(use("seek", { goal: "Open the seat map" })))
      .queueCall(turn(use("found", { report: "Row F is free" })))
      .queueCall(turn(use("act", { steps: [{ action: "click", role: "link", name: "Win a prize" }] })));
    // The seventh model call is not scripted: the run ends as a failed task.

    const started = await runner.submitMessage({ channel: "telegram", text: "Find seats near Berkeley" });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    const root = m.spans.find((s) => s.kind === "task")!;
    expect(root).toMatchObject({ traceId: taskId, parentSpanId: null, name: "Find seats near Berkeley" });
    expect(treeLines(m.tree(root.spanId))).toEqual([
      "task Find seats near Berkeley",
      "  turn turn 1",
      "    llm loop",
      "    tool web_search",
      "      web search",
      "    tool reason",
      "  turn turn 2",
      "    llm loop",
      "    tool run_helpers",
      "      helper helper 1 @helper-1",
      "        llm helper.turn @helper-1",
      "        tool web_search @helper-1",
      "          web search @helper-1",
      "        llm helper.turn @helper-1",
      "      helper helper 2 @helper-2",
      "        llm helper.turn @helper-2",
      "  turn turn 3",
      "    llm loop",
      "    tool run_script",
      "      script Compare two theaters",
      "        tool web_search",
      "          web search",
      "        tool web_search",
      "          web search",
      "        tool act",
      "          gate navigate",
      "  turn turn 4",
      "    llm loop",
      "    tool seek",
      "      seek.move move 1",
      "        llm seek.move",
      "  turn turn 5",
      "    llm loop",
      "    tool act [error]",
      "      gate click [blocked]",
      "  turn turn 6 [error]",
      "    llm loop [error]",
    ]);

    // Every span of the run is in the task's trace.
    expect(new Set(m.spans.map((s) => s.traceId))).toEqual(new Set([taskId]));

    // The script's calls point at their rows, which point at the script's row.
    const script = m.spans.find((s) => s.kind === "script")!;
    expect(script.attrs).toMatchObject({ purpose: "Compare two theaters", outcome: "ok", calls: 3, lines: 3, primitives: { search: 2, open: 1 } });
    const children = m.spans.filter((s) => s.parentSpanId === script.spanId);
    const rows = await store.toolCalls.listByTask(taskId);
    const scriptRow = rows.find((r) => r.toolName === "run_script")!;
    for (const child of children) {
      expect(child.ref?.table).toBe("tool_calls");
      expect(rows.find((r) => r.id === child.ref?.id)?.parentToolCallId).toBe(scriptRow.id);
    }

    // The refused click: the gate says why, on the site it worked on.
    const gate = m.spans.find((s) => s.kind === "gate" && s.name === "click")!;
    expect(gate).toMatchObject({ site: "127.0.0.1", attrs: expect.objectContaining({ decision: "refused", rule: "ad-refused" }) });

    // Helpers say how they ended.
    const helperSpans = m.spans.filter((s) => s.kind === "helper");
    expect(helperSpans.map((s) => s.attrs.status)).toEqual(["done", "done"]);

    // Lead tool spans mirror their tool_calls rows.
    const leadTools = m.spans.filter((s) => s.kind === "tool" && s.agent === "lead");
    expect(leadTools.map((s) => s.ref?.id).sort()).toEqual(rows.map((r) => r.id).sort());

    // A helper's tool keeps its input and result as a payload (the lead's are its tool_calls rows).
    const helperTool = m.spans.find((s) => s.kind === "tool" && s.agent === "helper-1")!;
    expect(m.payloads.get(helperTool.spanId)?.input).toEqual({ queries: ["amc metreon showtimes"] });
  });
});
