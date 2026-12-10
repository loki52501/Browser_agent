import { DeterministicGate } from "../src/runner/gate";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmCallResponse } from "../src/adapters/llm/Llm";
import { DEFAULT_AGENT_LIMITS, type AgentLimits } from "../src/model/providers";
import type { Gate } from "../src/runner/Runner";
import { ParallelHelperRunner, type HelperRunner } from "../src/runner/helpers";
import { seek } from "../src/runner/seek";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";

const SHOP = "http://127.0.0.1:4100";
const limits = (patch: Partial<AgentLimits>) => () => ({ ...DEFAULT_AGENT_LIMITS, ...patch });

function shopEngine(): FakeEngine {
  return new FakeEngine({
    initialUrl: `${SHOP}/`,
    pages: { "/": { title: "Shop", elements: [{ ref: "e1", role: "button", name: "Seats" }], pageText: "Seat map" } },
  });
}

function toolCall(name: string, input: Record<string, unknown>): LlmCallResponse {
  const id = randomUUID();
  return {
    contentBlocks: [{ type: "tool_use", id, name, input }],
    toolUses: [{ id, name, input }],
    text: "",
    stopReason: "tool_use",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "fake",
  };
}

describe("the owner's limits, read at run time", () => {
  it("seek stops at the most moves allowed, whatever the caller asks", async () => {
    const llm = new FakeLlm();
    for (let i = 0; i < 6; i++) llm.queueToolCall("scroll", { direction: "down" });
    const engine = shopEngine();

    const capped = await seek(
      { llm, model: "m", engine, gateCheck: async () => null, screenshotDir: "/tmp", shotPrefix: "t", maxMoves: 2 },
      { goal: "seats", maxMoves: 10 },
    );
    expect(capped).toMatchObject({ status: "not_found", report: "Did not reach the goal in 2 moves." });
    expect(llm.callRequests).toHaveLength(2);

    const unasked = await seek({ llm, model: "m", engine, gateCheck: async () => null, screenshotDir: "/tmp", shotPrefix: "t", maxMoves: 3 }, { goal: "seats" });
    expect(unasked.report).toBe("Did not reach the goal in 3 moves.");
  });

  it("helpers run at most maxHelpers at once, each within its turns and time, and every brief gets a report", async () => {
    const run = async (lim?: () => AgentLimits) => {
      let inFlight = 0;
      let most = 0;
      const llm = new FakeLlm();
      for (let i = 0; i < 3; i++) {
        llm.queueCall(async () => {
          most = Math.max(most, ++inFlight);
          await new Promise((r) => setTimeout(r, 20));
          inFlight--;
          return toolCall("report", { status: "done", report: `report ${i}` });
        });
      }
      const helpers = new ParallelHelperRunner({
        llm,
        gate: new DeterministicGate({}),
        webTools: new FakeWebTools(),
        screenshotDir: "/tmp",
        makeEngine: () => ({}) as Engine,
        limits: lim,
      });
      const reports = await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "a" }, { brief: "b" }, { brief: "c" }] });
      return { most, reports, llm };
    };

    const today = await run();
    expect(today.most).toBe(3);

    const one = await run(limits({ maxHelpers: 1, helperMaxTurns: 1, helperCeilingSeconds: 90 }));
    expect(one.most).toBe(1);
    expect(one.reports.map((r) => r.status)).toEqual(["done", "done", "done"]);
    // One turn is the last turn: only report is offered, and the brief states the stall rule.
    expect(one.llm.callRequests[0].tools.map((t) => t.name)).toEqual(["report"]);
    expect(JSON.stringify(one.llm.callRequests[0].messages)).toContain("Work until done. You are stopped if nothing changes for a minute.");
  });

  it("a helper's seek takes at most seekMaxMoves", async () => {
    const llm = new FakeLlm();
    llm.queueToolCall("seek", { goal: "seats", maxMoves: 10 });
    for (let i = 0; i < 12; i++) {
      llm.queueCall((req) =>
        req.purpose === "seek.move"
          ? toolCall("scroll", { direction: "down" })
          : toolCall("report", { status: "done", report: JSON.stringify(req.messages.at(-1)).match(/seek \w+ after \d+ moves/)?.[0] ?? "" }),
      );
    }
    const helpers = new ParallelHelperRunner({
      llm,
      gate: new DeterministicGate({}),
      webTools: null,
      screenshotDir: "/tmp",
      makeEngine: () => shopEngine(),
      limits: limits({ seekMaxMoves: 2 }),
    });
    const [report] = await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "seats", startUrl: `${SHOP}/` }] });
    expect(report.report).toBe("seek not_found after 2 moves");
  });

  it("the lead gets helperMaxRounds rounds of helpers, and its own seek takes at most seekMaxMoves", async () => {
    const store = new FakeStore();
    await store.settings.update({ maxTurns: 4 });
    const llm = new FakeLlm();
    const fakeHelpers: HelperRunner = {
      run: async (input) => input.briefs.map(() => ({ status: "done", report: "found it", ms: 1, turns: 1, urls: [] })),
    };
    const runner = new TaskRunner({
      store,
      engine: shopEngine(),
      llm,
      shopUrl: SHOP,
      allowRealWeb: false,
      helpers: fakeHelpers,
      limits: limits({ helperMaxRounds: 1, seekMaxMoves: 2 }),
    });
    llm.queueToolCall("run_helpers", { helpers: [{ brief: "look up showtimes" }] });
    llm.queueToolCall("run_helpers", { helpers: [{ brief: "look again" }] });
    llm.queueToolCall("seek", { goal: "seats", maxMoves: 10 });
    for (let i = 0; i < 12; i++) {
      llm.queueCall((req) => (req.purpose === "seek.move" ? toolCall("scroll", { direction: "down" }) : toolCall("note", { kind: "next", text: "stop here" })));
    }

    const res = await runner.submitMessage({ channel: "telegram", externalId: randomUUID(), text: "Find showtimes" });
    await runner.waitForIdle();

    const calls = await store.toolCalls.listByTask((res as { taskId: string }).taskId);
    const rounds = calls.filter((c) => c.toolName === "run_helpers");
    expect(rounds[0].resultText).toContain("[Orchestrator check: helper round 1 of 1]");
    expect(rounds[1].resultJson).toEqual({ error: "helper_rounds_exhausted" });
    expect(rounds[1].resultText).toContain("All 1 helper rounds are used.");
    expect(calls.find((c) => c.toolName === "seek")?.resultText).toMatch(/^seek not_found after 2 moves/);
  });
});
