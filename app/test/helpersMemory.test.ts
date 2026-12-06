import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmAdapter } from "../src/adapters/llm/Llm";
import type { Gate } from "../src/runner/Runner";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { createMemoryGuard } from "../src/runner/memoryGuard";

describe("helpers under the memory guard", () => {
  it("opens no tab and reports blocked when no tab fits in free memory", async () => {
    let engines = 0;
    const helpers = new ParallelHelperRunner({
      llm: {} as LlmAdapter,
      gate: {} as Gate,
      webTools: null,
      screenshotDir: "/tmp",
      memory: createMemoryGuard({ floorMb: 400, tabMb: 250, waitMs: 0, freeMb: () => 500 }),
      makeEngine: () => {
        engines++;
        return {} as Engine;
      },
    });
    const reports = await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "a" }, { brief: "b" }] });
    expect(engines).toBe(0);
    expect(reports.map((r) => r.status)).toEqual(["blocked", "blocked"]);
    expect(reports[0].report).toMatch(/low on memory \(500 MB free\)/);
  });
});
