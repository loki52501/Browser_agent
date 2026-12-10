import { describe, expect, it } from "vitest";
import type { OwnTabView, StepOutcome } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";

function setup(tabs: OwnTabView[], newTabs?: StepOutcome["newTabs"]) {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: { "/": { title: "Shop", elements: [{ ref: "e1", role: "link", name: "Receipt" }] } },
    pageFacts: { moneyInPlay: false, moneySignals: [] },
    stepHandler: (step): StepOutcome | undefined =>
      step.action === "click" && newTabs ? { step, ok: true, status: "ok", ms: 1, newTabs } : undefined,
  });
  let released = 0;
  Object.assign(engine, {
    ownTabs: async () => tabs,
    releaseTabs: async () => {
      released += 1;
    },
  });
  const llm = new FakeLlm();
  const runner = new TaskRunner({ store, engine, llm, shopUrl, allowRealWeb: false, gate: new DeterministicGate({ shopUrl }) });
  return { store, engine, llm, runner, released: () => released };
}

async function runOneAct(ctx: ReturnType<typeof setup>, steps: unknown[]) {
  ctx.llm.queueToolCall("act", { steps });
  ctx.llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
  ctx.llm.queueJsonData({ verdict: "met", reason: "ok" });
  const started = await ctx.runner.submitMessage({ channel: "terminal", text: "Get the receipt" });
  const taskId = (started as { taskId: string }).taskId;
  await ctx.runner.waitForIdle();
  return (await ctx.store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act")!;
}

const tabs: OwnTabView[] = [
  { n: 1, url: `${shopUrl}/`, title: "Shop", current: false },
  { n: 2, url: "https://elsewhere.example.org/", title: "Elsewhere", current: true, opener: 1 },
  { n: 3, url: `${shopUrl}/receipt`, title: "Receipt", current: false, opener: 1 },
];

describe("tab step through the gate", () => {
  it("refuses a switch to a tab whose origin the gate blocks, like navigate", async () => {
    const ctx = setup([...tabs.map((t) => ({ ...t, current: t.n === 1 }))]);
    const call = await runOneAct(ctx, [{ action: "tab", op: "switch", tab: 2 }]);
    expect(call.isError).toBe(true);
    expect(call.resultText).toContain("Navigation to https://elsewhere.example.org blocked");
    expect(ctx.engine.ran.filter((s) => s.action === "tab")).toEqual([]);
  });

  it("runs a switch to an allowed tab, and back to the opener", async () => {
    const ctx = setup(tabs.map((t) => ({ ...t, current: t.n === 3 })));
    await runOneAct(ctx, [
      { action: "tab", op: "switch", tab: 1 },
      { action: "tab", op: "back" },
    ]);
    expect(ctx.engine.ran).toEqual([
      { action: "tab", op: "switch", tab: 1 },
      { action: "tab", op: "back" },
    ]);
  });
});

describe("a click's new tab in the step result", () => {
  it("tells the lead what happened and how to go back when unclear", async () => {
    const ctx = setup(tabs, [
      {
        decision: "focused",
        reason: "unclear",
        tab: { n: 2, url: "https://partner.example.org/offer", title: "Offer" },
        opener: { n: 1, url: `${shopUrl}/thanks`, title: "Thanks" },
      },
    ]);
    const call = await runOneAct(ctx, [{ action: "click", role: "link", name: "Receipt" }]);
    expect(call.resultText).toContain(
      `both tabs changed; now in the new tab 2: https://partner.example.org/offer "Offer"; tab 1 is now ${shopUrl}/thanks "Thanks". To go back use act {"action":"tab","op":"back"}`,
    );
  });

  it("says a closed ad tab was closed, and the task end releases the tabs", async () => {
    const ctx = setup(tabs, [
      {
        decision: "closed",
        reason: "ad_host",
        detail: "doubleclick.net",
        tab: { n: 0, url: "https://ad.doubleclick.net/x", title: "" },
        opener: { n: 1, url: `${shopUrl}/`, title: "Shop" },
      },
    ]);
    const call = await runOneAct(ctx, [{ action: "click", role: "link", name: "Receipt" }]);
    expect(call.resultText).toContain("new tab closed (ad host doubleclick.net): https://ad.doubleclick.net/x");
    expect(ctx.released()).toBe(1);
  });
});
