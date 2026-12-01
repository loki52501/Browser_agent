import { describe, expect, it } from "vitest";
import { approvalSummary, needsApproval } from "../src/gate";

describe("gate", () => {
  it("asks before paying", () => {
    expect(needsApproval({ action: "click", role: "button", name: "Pay ₹18,500" })).toBe(true);
    expect(needsApproval({ action: "click", role: "button", name: "Place order" })).toBe(true);
  });
  it("does not ask for ordinary steps", () => {
    expect(needsApproval({ action: "click", role: "button", name: "Add to cart" })).toBe(false);
    expect(needsApproval({ action: "click", role: "button", name: "Continue to payment" })).toBe(false);
    expect(needsApproval({ action: "fill", role: "textbox", name: "Pay reference", value: "x" })).toBe(false);
  });
  it("describes the action from the real button and host", () => {
    expect(approvalSummary({ action: "click", role: "button", name: "Pay ₹18,500" }, "http://127.0.0.1:4100/pay")).toBe(
      'About to click "Pay ₹18,500" on 127.0.0.1:4100',
    );
  });
});
