import { describe, expect, it, vi } from "vitest";
import { Approvals } from "../src/approvals";

describe("Approvals", () => {
  it("resolves once, with the decision given", async () => {
    const a = new Approvals(120000);
    const { approvalId, decision } = a.request("t1", "About to pay");
    expect(a.pending()).toEqual({ approvalId, taskId: "t1", summary: "About to pay" });
    expect(a.resolve(approvalId, "approve")).toBe(true);
    expect(a.resolve(approvalId, "cancel")).toBe(false);
    expect(await decision).toBe("approve");
    expect(a.pending()).toBeNull();
  });
  it("times out as its own decision", async () => {
    vi.useFakeTimers();
    const a = new Approvals(120000);
    const { decision } = a.request("t1", "About to pay");
    vi.advanceTimersByTime(120000);
    expect(await decision).toBe("timeout");
    vi.useRealTimers();
  });
  it("ignores an unknown id", () => {
    expect(new Approvals(1000).resolve("nope", "approve")).toBe(false);
  });
});
