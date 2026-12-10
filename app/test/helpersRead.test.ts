import { DeterministicGate } from "../src/runner/gate";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmCallResponse } from "../src/adapters/llm/Llm";
import type { Gate } from "../src/runner/Runner";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { createMemoryGuard } from "../src/runner/memoryGuard";
import { FakeLlm, FakeWebTools } from "./fakes";

const PAGE = "https://cinema.example.com/showtimes";
const TEXT = `Showtimes today: 4:45p and 7:30p. ${"Tickets on sale at the box office and online. ".repeat(8)}`;

function reply(name: string, input: Record<string, unknown>): LlmCallResponse {
  return {
    contentBlocks: [],
    text: "",
    toolUses: [{ id: `${name}-1`, name, input }],
    stopReason: "tool_use",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "haiku",
  };
}

describe("a helper that only reads", () => {
  it("reads its page and reports without asking the memory guard for a tab", async () => {
    const guard = createMemoryGuard({ floorMb: 400, tabMb: 250, waitMs: 0, freeMb: () => 500 });
    let admits = 0;
    let engines = 0;
    const llm = new FakeLlm();
    llm.queueCall(reply("read_page", { urls: [PAGE], objective: "today's showtimes" }));
    llm.queueCall(reply("report", { status: "done", report: "4:45p and 7:30p" }));
    const web = new FakeWebTools({ pages: { [PAGE]: { title: "Showtimes", text: TEXT } } });
    const helpers = new ParallelHelperRunner({
      llm,
      gate: new DeterministicGate({}),
      webTools: web,
      screenshotDir: "/tmp",
      memory: { ...guard, admitTab: (c) => (admits++, guard.admitTab(c)) },
      makeEngine: () => {
        engines++;
        return {} as Engine;
      },
    });

    const [report] = await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "showtimes", startUrl: PAGE }] });

    expect(report).toMatchObject({ status: "done", report: "4:45p and 7:30p", urls: [PAGE] });
    expect(admits).toBe(0);
    expect(engines).toBe(0);
    expect(web.extractCalls.map((c) => c.urls)).toEqual([[PAGE]]);
    const toolResult = JSON.stringify(llm.callRequests[1].messages);
    expect(toolResult).toContain("Showtimes today: 4:45p and 7:30p.");
    expect(llm.callRequests[0].tools.map((t) => t.name)).toContain("read_page");
  });

  it("is told to read first, and gets a tool error instead of a tab when memory is short", async () => {
    const llm = new FakeLlm();
    llm.queueCall(reply("observe", {}));
    llm.queueCall(reply("report", { status: "blocked", report: "no tab" }));
    let engines = 0;
    const helpers = new ParallelHelperRunner({
      llm,
      gate: new DeterministicGate({}),
      webTools: new FakeWebTools(),
      screenshotDir: "/tmp",
      memory: createMemoryGuard({ floorMb: 400, tabMb: 250, waitMs: 0, freeMb: () => 500 }),
      makeEngine: () => {
        engines++;
        return {} as Engine;
      },
    });

    const [report] = await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "b", startUrl: PAGE }] });

    expect(report.status).toBe("blocked");
    expect(engines).toBe(0);
    const first = JSON.stringify(llm.callRequests[0].messages);
    expect(first).toContain("Read it with read_page first");
    expect(JSON.stringify(llm.callRequests[1].messages)).toContain("No browser tab: the server is low on memory (500 MB free)");
  });
});
