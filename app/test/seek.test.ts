import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmAdapter, LlmCallResponse } from "../src/adapters/llm/Llm";
import type { Snapshot, Step } from "../src/model/types";
import { seek } from "../src/runner/seek";

function fakeLlm(moves: Array<{ name: string; input: Record<string, unknown> }>): LlmAdapter & { calls: number } {
  let i = 0;
  const llm = {
    calls: 0,
    async call(): Promise<LlmCallResponse> {
      llm.calls++;
      const use = moves[i++] ?? { name: "not_found", input: { reason: "out of moves" } };
      return {
        contentBlocks: [{ type: "tool_use", id: `u${i}`, name: use.name, input: use.input }],
        toolUses: [{ id: `u${i}`, name: use.name, input: use.input }],
        text: "",
        stopReason: "tool_use",
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 1,
        model: "fake",
      };
    },
    async completeJson() {
      throw new Error("unused");
    },
  };
  return llm as LlmAdapter & { calls: number };
}

function fakeEngine(acted: Step[]): Engine {
  const snap = { url: "https://x.test/p", title: "P", elements: [], pageText: "Showtimes", screenshotBase64: "AAAA" } as unknown as Snapshot;
  return {
    snapshot: async () => snap,
    act: async (steps: Step[]) => {
      acted.push(...steps);
      return steps.map((step) => ({ step, ok: true, ms: 1 }));
    },
  } as unknown as Engine;
}

const base = { model: "claude-haiku-5-5", screenshotDir: ".", shotPrefix: "t" };

describe("seek (fast screen loop)", () => {
  it("scrolls and clicks with the decision model until the goal is found, without the orchestrator", async () => {
    const acted: Step[] = [];
    const llm = fakeLlm([
      { name: "scroll", input: { direction: "down", target: { role: "dialog", name: "AMC Metreon 16" } } },
      { name: "click", input: { role: "button", name: "Check Seats", nth: 1 } },
      { name: "found", input: { report: "4:45p: front row free" } },
    ]);
    const res = await seek({ ...base, llm, engine: fakeEngine(acted), gateCheck: async () => null }, { goal: "seats at 4:45p" });
    expect(res.status).toBe("found");
    expect(res.report).toBe("4:45p: front row free");
    expect(acted.map((s) => s.action)).toEqual(["scroll", "click"]);
    expect((acted[1] as { nth?: number }).nth).toBe(1);
    expect(llm.calls).toBe(3);
  });

  it("stops before a click the gate refuses and never runs it", async () => {
    const acted: Step[] = [];
    const llm = fakeLlm([{ name: "click", input: { role: "button", name: "Place order" } }]);
    const res = await seek(
      { ...base, llm, engine: fakeEngine(acted), gateCheck: async (s) => (s.action === "click" ? "needs approval" : null) },
      { goal: "buy" },
    );
    expect(res.status).toBe("blocked");
    expect(acted).toHaveLength(0);
  });

  it("ends after a final click and gives up after the move limit", async () => {
    const acted: Step[] = [];
    const finalClick = await seek(
      { ...base, llm: fakeLlm([{ name: "click", input: { role: "link", name: "Preview", final: true } }]), engine: fakeEngine(acted), gateCheck: async () => null },
      { goal: "open preview" },
    );
    expect(finalClick.status).toBe("found");
    const endless = await seek(
      { ...base, llm: fakeLlm(Array(20).fill({ name: "scroll", input: { direction: "down" } })), engine: fakeEngine([]), gateCheck: async () => null },
      { goal: "x", maxMoves: 3 },
    );
    expect(endless.status).toBe("not_found");
    expect(endless.moves).toHaveLength(3);
  });
});
