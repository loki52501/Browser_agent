import { describe, expect, it } from "vitest";
import { runMemoryEvaluation } from "../scripts/eval-memory";

describe("20-task memory on/off evaluation", () => {
  it("runs all 20 tasks with memory off vs on and improves success rate and turns", async () => {
    const report = await runMemoryEvaluation();

    expect(report.memoryOff.totalTasks).toBe(20);
    expect(report.memoryOn.totalTasks).toBe(20);
    expect(report.memoryOff.results).toHaveLength(20);
    expect(report.memoryOn.results).toHaveLength(20);

    expect(report.memoryOn.succeeded).toBe(20);
    expect(report.memoryOn.succeeded).toBeGreaterThanOrEqual(
      report.memoryOff.succeeded
    );
    expect(report.memoryOn.avgTurns).toBeLessThan(report.memoryOff.avgTurns);
    expect(report.deltas.avgTurnsDelta).toBeLessThan(0);

    for (const r of report.memoryOn.results) {
      expect(r.turns).toBeGreaterThan(0);
      expect(r.status).toBe("done");
    }
  });
});
