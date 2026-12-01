import { describe, expect, it } from "vitest";
import { Approvals } from "../src/approvals";
import { EventBus } from "../src/events";
import type { PlanOutput } from "../src/planner/Planner";
import { ScriptedPlanner } from "../src/planner/scripted";
import { Runner } from "../src/runner";
import type { PageElement } from "../src/types";
import { FakeEngine, MemoryRecipes } from "./fakes";

const SHOP_URL = "http://127.0.0.1:4100/";

const SHOP_PAGES: Record<string, PageElement[]> = {
  "/": [{ ref: "@e1", role: "link", name: "Grade-A English Willow Bat" }],
  "/product/english-willow-bat": [
    { ref: "@e1", role: "combobox", name: "Size" },
    { ref: "@e2", role: "button", name: "Add to cart" },
  ],
  "/cart": [{ ref: "@e1", role: "link", name: "Checkout" }],
  "/checkout": [
    { ref: "@e1", role: "textbox", name: "Full name" },
    { ref: "@e2", role: "textbox", name: "Address" },
    { ref: "@e3", role: "textbox", name: "City" },
    { ref: "@e4", role: "textbox", name: "Postal code" },
    { ref: "@e5", role: "textbox", name: "Phone" },
    { ref: "@e6", role: "button", name: "Continue to payment" },
  ],
  "/pay": [{ ref: "@e1", role: "button", name: "Pay ₹18,500" }],
  "/done": [{ ref: "@e1", role: "heading", name: "Order confirmed" }],
};

const SHOP_TRANSITIONS: Record<string, string> = {
  "/|link|Grade-A English Willow Bat": "/product/english-willow-bat",
  "/product/english-willow-bat|button|Add to cart": "/cart",
  "/cart|link|Checkout": "/checkout",
  "/checkout|button|Continue to payment": "/pay",
  "/pay|button|Pay ₹18,500": "/done",
};

const DEFAULT_PLANS: Record<string, PlanOutput> = {
  "/": {
    done: false,
    summary: "",
    steps: [{ action: "click", role: "link", name: "Grade-A English Willow Bat" }],
  },
  "/product/english-willow-bat": {
    done: false,
    summary: "",
    steps: [
      { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
      { action: "click", role: "button", name: "Add to cart" },
    ],
  },
  "/cart": {
    done: false,
    summary: "",
    steps: [{ action: "click", role: "link", name: "Checkout" }],
  },
  "/checkout": {
    done: false,
    summary: "",
    steps: [
      { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
      { action: "fill", role: "textbox", name: "Address", value: "42 MG Road" },
      { action: "fill", role: "textbox", name: "City", value: "Bengaluru" },
      { action: "fill", role: "textbox", name: "Postal code", value: "560001" },
      { action: "fill", role: "textbox", name: "Phone", value: "+91 98765 43210" },
      { action: "click", role: "button", name: "Continue to payment" },
    ],
  },
  "/pay": {
    done: false,
    summary: "",
    steps: [{ action: "click", role: "button", name: "Pay ₹18,500" }],
  },
  "/done": {
    done: true,
    summary: "Order confirmed",
    steps: [],
  },
};

function approveWhenAsked(bus: EventBus, approvals: Approvals, decision: "approve" | "cancel") {
  const pending = approvals.pending();
  if (pending) approvals.resolve(pending.approvalId, decision);
  return bus.on((e) => {
    if (e.type === "approval-requested") {
      approvals.resolve(e.approvalId, decision);
    }
  });
}

function setup(options?: { approvalTimeoutMs?: number; plannerOverrides?: Record<string, PlanOutput> }) {
  const engine = new FakeEngine(SHOP_PAGES, SHOP_TRANSITIONS, SHOP_URL);
  const planner = new ScriptedPlanner({ ...DEFAULT_PLANS, ...options?.plannerOverrides });
  const approvals = new Approvals(options?.approvalTimeoutMs ?? 120000);
  const bus = new EventBus();
  const recipes = new MemoryRecipes();
  const runner = new Runner({
    engine,
    planner,
    approvals,
    bus,
    recipes,
    shopUrl: SHOP_URL,
    profile: { name: "Asha Rao" },
  });
  return { runner, engine, bus, approvals, recipes };
}

describe("Runner", () => {
  it("completes an order, asking for approval exactly once, and saves a recipe", async () => {
    const { runner, engine, bus, approvals, recipes } = setup();
    approveWhenAsked(bus, approvals, "approve");
    expect(runner.start("buy the bat", "terminal")).toHaveProperty("taskId");
    await runner.idle();
    const events = bus.history();
    expect(events.filter((e) => e.type === "approval-requested")).toHaveLength(1);
    const end = events.at(-1)!;
    expect(end).toMatchObject({ type: "task-finished", status: "done", mode: "ai", aiCalls: 6 });
    expect(engine.ran.at(-1)).toEqual({ action: "click", role: "button", name: "Pay ₹18,500" });
    expect(recipes.latest()!.pages.map((p) => p.path)).toEqual([
      "/",
      "/product/english-willow-bat",
      "/cart",
      "/checkout",
      "/pay",
    ]);
  });

  it("does not pay when the approval is cancelled", async () => {
    const { runner, engine, bus, approvals } = setup();
    approveWhenAsked(bus, approvals, "cancel");
    runner.start("buy the bat", "terminal");
    await runner.idle();
    expect(bus.history().at(-1)).toMatchObject({ type: "task-finished", status: "cancelled" });
    expect(engine.ran.some((s) => "name" in s && s.name.startsWith("Pay"))).toBe(false);
  });

  it("does not pay when nobody answers the approval", async () => {
    const { runner, engine, bus } = setup({ approvalTimeoutMs: 20 });
    runner.start("buy the bat", "terminal");
    await runner.idle();
    expect(bus.history().filter((e) => e.type === "approval-resolved")).toMatchObject([{ decision: "timeout" }]);
    expect(bus.history().at(-1)).toMatchObject({ type: "task-finished", status: "cancelled" });
    expect(engine.ran.some((s) => "name" in s && s.name.startsWith("Pay"))).toBe(false);
  });

  it("refuses a second request while one is running", async () => {
    const { runner, bus, approvals } = setup();
    runner.start("buy the bat", "terminal");
    expect(runner.start("buy gloves", "telegram")).toEqual({ busy: true });
    expect(runner.replay("telegram")).toEqual({ busy: true });
    approveWhenAsked(bus, approvals, "approve");
    await runner.idle();
    expect(bus.history().filter((e) => e.type === "task-started")).toHaveLength(1);
  });

  it("clicks nothing for an element that is not there, and fails after looking twice", async () => {
    const { runner, engine, bus } = setup({
      plannerOverrides: {
        "/": { done: false, summary: "", steps: [{ action: "click", role: "link", name: "English Willow Bat" }] },
      },
    });
    runner.start("buy the bat", "terminal");
    await runner.idle();
    expect(engine.ran).toEqual([]);
    const end = bus.history().at(-1)!;
    expect(end).toMatchObject({ type: "task-finished", status: "failed" });
    expect((end as any).summary).toContain('not found: link "English Willow Bat"');
    expect(bus.history().filter((e) => e.type === "ai-call")).toHaveLength(2);
  });

  it("replays the saved order with no AI calls and still asks before paying", async () => {
    const { runner, engine, bus, approvals } = setup();
    approveWhenAsked(bus, approvals, "approve");
    runner.start("buy the bat", "terminal");
    await runner.idle();
    const before = bus.history().length;
    engine.ran.length = 0;
    expect(runner.replay("terminal")).toHaveProperty("taskId");
    await runner.idle();
    const events = bus.history().slice(before);
    expect(events.some((e) => e.type === "ai-call")).toBe(false);
    expect(events.filter((e) => e.type === "approval-requested")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "task-finished", status: "done", mode: "replay", aiCalls: 0 });
    expect(engine.ran.at(-1)).toEqual({ action: "click", role: "button", name: "Pay ₹18,500" });
  });

  it("has nothing to replay before any run", () => {
    expect(setup().runner.replay("terminal")).toEqual({ none: true });
  });
});
