import { describe, expect, it } from "vitest";
import { summarise } from "../src/panel/server";
import type { TaskEvent } from "../src/types";

const ai: TaskEvent[] = [
  { type: "task-started", taskId: "t1", goal: "buy the bat", channel: "phone", mode: "ai", at: 1000 },
  { type: "ai-call", taskId: "t1", count: 1, ms: 900, at: 1900 },
  { type: "step", taskId: "t1", index: 0, step: { action: "click", role: "link", name: "Grade-A English Willow Bat" }, ok: true, ms: 120, at: 2020 },
  { type: "approval-requested", taskId: "t1", approvalId: "a1", summary: 'About to click "Pay ₹18,500" on 127.0.0.1:4100', channel: "phone", at: 3000 },
];

describe("summarise", () => {
  it("shows a running task waiting for approval", () => {
    const s = summarise(ai);
    expect(s.current).toMatchObject({ goal: "buy the bat", mode: "ai", channel: "phone", aiCalls: 1, waitingFor: 'About to click "Pay ₹18,500" on 127.0.0.1:4100', finished: null });
    expect(s.current!.steps).toEqual([{ text: 'Click "Grade-A English Willow Bat"', ok: true, ms: 120 }]);
  });
  it("keeps the last AI run and the last replay for comparison", () => {
    const s = summarise([
      ...ai,
      { type: "approval-resolved", taskId: "t1", approvalId: "a1", decision: "approve", at: 4000 },
      { type: "task-finished", taskId: "t1", status: "done", summary: "Order WC-123456", aiCalls: 6, ms: 24300, mode: "ai", channel: "phone", at: 25300 },
      { type: "task-started", taskId: "t2", goal: "buy the bat", channel: "phone", mode: "replay", at: 30000 },
      { type: "task-finished", taskId: "t2", status: "done", summary: "Order WC-654321", aiCalls: 0, ms: 2100, mode: "replay", channel: "phone", at: 32100 },
    ]);
    expect(s.lastAiRun).toEqual({ ms: 24300, aiCalls: 6 });
    expect(s.lastReplay).toEqual({ ms: 2100, aiCalls: 0 });
    expect(s.current!.finished).toMatchObject({ status: "done", ms: 2100 });
    expect(s.current!.waitingFor).toBeNull();
  });
  it("is empty before any task", () => {
    expect(summarise([])).toEqual({ current: null, lastAiRun: null, lastReplay: null });
  });
});
