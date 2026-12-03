import { describe, expect, it } from "vitest";
import type { TaskRecord } from "../src/model/types";
import { orchestratorRoundNote, previousTaskContext } from "../src/runner/orchestration";

function task(o: Partial<TaskRecord>): TaskRecord {
  return {
    id: "t",
    conversationId: "c",
    channel: "panel",
    mode: "ai",
    goal: "goal",
    status: "done",
    checkpoint: { goal: "goal", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 },
    pendingQuestion: null,
    summary: null,
    turnCount: 1,
    consecutiveFailedTurns: 0,
    skillId: null,
    scope: "lookup",
    createdAt: "2026-12-03T10:00:00.000Z",
    startedAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:05:00.000Z",
    finishedAt: "2026-12-03T10:05:00.000Z",
    ...o,
  } as TaskRecord;
}

describe("previousTaskContext", () => {
  const now = new Date("2026-12-03T11:00:00.000Z");
  const current = { id: "new", createdAt: "2026-12-03T10:30:00.000Z" };

  it("carries the last finished request, its result and findings into a follow-up", () => {
    const prior = task({
      id: "old",
      goal: "Check seats for Avengers at SF theaters",
      summary: "Regal Stonestown ScreenX 5:30p has row 1 open.",
      checkpoint: {
        goal: "x",
        criteria: [],
        checked: [{ item: "AMC Metreon 16 8:30p", result: "sold out", addedAt: "2026-12-03T10:04:00.000Z" }],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      } as TaskRecord["checkpoint"],
    });
    const text = previousTaskContext(current, [prior, task({ id: "new", status: "running", finishedAt: null })], now)!;
    expect(text).toContain("Earlier request (done): Check seats for Avengers at SF theaters");
    expect(text).toContain("Regal Stonestown ScreenX 5:30p has row 1 open.");
    expect(text).toContain("- AMC Metreon 16 8:30p => sold out");
    expect(text).toContain("follow-up");
  });

  it("picks the most recent ended task and ignores running ones and the task itself", () => {
    const a = task({ id: "a", goal: "first", finishedAt: "2026-12-03T09:00:00.000Z" });
    const b = task({ id: "b", goal: "second", finishedAt: "2026-12-03T10:10:00.000Z", status: "cancelled" });
    const running = task({ id: "r", goal: "running", status: "running", finishedAt: null });
    expect(previousTaskContext(current, [a, b, running], now)).toContain("Earlier request (cancelled): second");
  });

  it("returns null when the last request ended more than a day ago or there is none", () => {
    const old = task({ id: "o", finishedAt: "2026-12-01T09:00:00.000Z" });
    expect(previousTaskContext(current, [old], now)).toBeNull();
    expect(previousTaskContext(current, [], now)).toBeNull();
  });
});

describe("orchestratorRoundNote", () => {
  const criteria = ["Seats checked at 3 theaters", "Best option recommended"];

  it("lists the criteria and failed helpers and asks for another round for the missing parts", () => {
    const note = orchestratorRoundNote(1, criteria, [
      { status: "done", brief: "Metreon", report: "ok" },
      { status: "timeout", brief: "Kabuki seats", report: "ran out" },
    ]);
    expect(note).toContain("helper round 1 of 3");
    expect(note).toContain("- Seats checked at 3 theaters");
    expect(note).toContain("helper 2 (timeout): Kabuki seats");
    expect(note).toContain("call run_helpers again with briefs ONLY for the missing parts");
  });

  it("on the last round tells the lead to finish with what it has", () => {
    const note = orchestratorRoundNote(3, criteria, [{ status: "done", brief: "x", report: "y" }]);
    expect(note).toContain("last helper round");
    expect(note).not.toContain("call run_helpers again");
  });
});
