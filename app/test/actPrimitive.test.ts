import { describe, expect, it, vi } from "vitest";
import type { Gate } from "../src/runner/Runner";
import type { PageStateRaw, SettleResult, StepOutcome } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { expandComposite, nameMatchesDate, nextDatePickerStep } from "../src/runner/primitives/composite";
import { findNoiseDismissal } from "../src/runner/primitives/noiseRules";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";
import type { FakeEngineOptions } from "./fakes/engine";

const shopUrl = "http://127.0.0.1:4100";

interface ActResult {
  outcomes: StepOutcome[];
  stoppedReason: string | null;
  needsReinforce: boolean;
  urlAfter: string;
  pageView?: string;
  snapshot?: { url: string };
}

function state(url: string, blocks: PageStateRaw["blocks"], extra: Partial<PageStateRaw> = {}): PageStateRaw {
  return {
    url,
    title: "Cinema",
    openRequests: 0,
    dialogs: [],
    loadErrors: [],
    blocks,
    scriptHosts: [],
    loadingSigns: [],
    moneyInPlay: false,
    ...extra,
  };
}

const showtimesPage: FakeEngineOptions["pages"] = {
  "/": {
    title: "Film",
    elements: [{ ref: "e1", role: "link", name: "Showtimes" }],
  },
  "/showtimes": {
    title: "Showtimes",
    elements: [
      { ref: "e2", role: "link", name: "7:30pm" },
      { ref: "e3", role: "link", name: "10:00pm" },
    ],
  },
  "/seats": {
    title: "Seats",
    elements: [{ ref: "e9", role: "button", name: "Seat I3" }],
    pageState: state(`${shopUrl}/seats`, [
      { region: "main", kind: "heading", text: "Seat map", level: 2 },
      { region: "main", kind: "control", ref: "e9", role: "button", name: "Seat I3" },
    ]),
  },
};

function setup(
  opts: Partial<FakeEngineOptions> & { gate?: Gate; scopeModel?: string } = {},
) {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: showtimesPage,
    transitions: {
      "/|link|Showtimes": "/showtimes",
      "/showtimes|link|7:30pm": "/seats",
    },
    pageFacts: { moneyInPlay: false, moneySignals: [] },
    ...opts,
  });
  const llm = new FakeLlm();
  const gate = opts.gate ?? new DeterministicGate({ shopUrl });
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate,
    ...(opts.scopeModel ? { scopeModel: opts.scopeModel } : {}),
  });
  return { store, engine, llm, runner, gate };
}

/** Runs one act call in a task, then gives up; returns the act's tool call. */
async function runOneAct(
  ctx: ReturnType<typeof setup>,
  steps: unknown[],
  goal = "Find showtimes",
) {
  ctx.llm.queueToolCall("act", { steps });
  ctx.llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
  ctx.llm.queueJsonData({ verdict: "met", reason: "ok" });
  const started = await ctx.runner.submitMessage({ channel: "terminal", text: goal });
  const taskId = (started as { taskId: string }).taskId;
  await ctx.runner.waitForIdle();
  const toolCall = (await ctx.store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act")!;
  return { taskId, toolCall, result: toolCall.resultJson as unknown as ActResult };
}

describe("act primitive: step lists", () => {
  it("runs steps across two pages while targets exist", async () => {
    const ctx = setup();
    const { result, toolCall } = await runOneAct(ctx, [
      { action: "click", role: "link", name: "Showtimes" },
      { action: "click", role: "link", name: "7:30pm" },
    ]);
    expect(result.outcomes.map((o) => o.ok)).toEqual([true, true]);
    expect(result.stoppedReason).toBeNull();
    expect(result.urlAfter).toBe(`${shopUrl}/seats`);
    expect(toolCall.resultText).toContain(`ok click "Showtimes" → went to ${shopUrl}/showtimes`);
    expect(toolCall.isError).toBe(false);
  });

  it("stops when an expected result fails and asks to reinforce", async () => {
    const ctx = setup();
    const { result, toolCall } = await runOneAct(ctx, [
      { action: "click", role: "link", name: "Showtimes", expect: { appears: { role: "button", name: "Select seats" } } },
      { action: "click", role: "link", name: "7:30pm" },
    ]);
    expect(result.outcomes).toHaveLength(1);
    expect(result.needsReinforce).toBe(true);
    expect(toolCall.resultText).toContain('button "Select seats" did not appear');
    expect(toolCall.resultText).toContain("call reinforce");
    expect(ctx.engine.ran.map((s) => ("name" in s ? s.name : s.action))).toEqual(["Showtimes"]);
  });

  it("stops when the next target is missing", async () => {
    const ctx = setup();
    const { result } = await runOneAct(ctx, [
      { action: "click", role: "link", name: "Showtimes" },
      { action: "click", role: "link", name: "9:00pm" },
      { action: "click", role: "link", name: "7:30pm" },
    ]);
    expect(result.stoppedReason).toBe('not found: link "9:00pm"');
    expect(result.needsReinforce).toBe(false);
    expect(ctx.engine.ran.map((s) => ("name" in s ? s.name : s.action))).toEqual(["Showtimes"]);
  });

  it("stops on a dialog", async () => {
    const ctx = setup({
      stepHandler: (step) => {
        if (step.action === "click" && step.name === "Showtimes") {
          return { step, ok: true, status: "ok", ms: 1, dialog: { message: "Leave this page?" } };
        }
      },
    });
    const { result, toolCall } = await runOneAct(ctx, [
      { action: "click", role: "link", name: "Showtimes" },
      { action: "click", role: "link", name: "7:30pm" },
    ]);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0].dialog).toEqual({ message: "Leave this page?" });
    expect(result.needsReinforce).toBe(false);
    expect(toolCall.resultText).toContain('"Leave this page?"');
    expect(toolCall.resultText).toContain('"action":"dialog"');
  });

  it("answers a dialog through the gate: a payment confirm needs approval", async () => {
    const ctx = setup({
      stepHandler: (step) => {
        if (step.action === "click" && step.name === "Showtimes") {
          return { step, ok: true, status: "ok", ms: 1, dialog: { message: "Confirm payment?" } };
        }
      },
    });
    const classify = vi.spyOn(ctx.gate, "classifyStep");
    ctx.llm.queueToolCall("act", { steps: [{ action: "click", role: "link", name: "Showtimes" }] });
    ctx.llm.queueToolCall("act", { steps: [{ action: "dialog", accept: true }] });
    const started = await ctx.runner.submitMessage({ channel: "terminal", text: "Buy tickets" });
    const taskId = (started as { taskId: string }).taskId;
    const deadline = Date.now() + 3000;
    while ((await ctx.runner.status()).status !== "waiting_approval" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await ctx.runner.status()).status).toBe("waiting_approval");
    const asked = classify.mock.calls.map((c) => c[0]).find((s) => s.action === "click" && s.name === "Confirm payment?");
    expect(asked).toBeDefined();
    expect(ctx.store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toHaveLength(1);
    expect(ctx.engine.dialogAnswers).toEqual([]);
    await ctx.runner.cancelActive();
    await ctx.runner.waitForIdle();
  });

  it("dismissing a dialog needs no approval and answers it", async () => {
    const ctx = setup();
    const { result } = await runOneAct(ctx, [{ action: "dialog", accept: false }]);
    expect(result.outcomes[0].ok).toBe(true);
    expect(ctx.engine.dialogAnswers).toEqual([{ accept: false }]);
  });

  it("appends the compact page view after a page-changing step", async () => {
    const ctx = setup();
    const { result, toolCall } = await runOneAct(ctx, [
      { action: "click", role: "link", name: "Showtimes" },
      { action: "click", role: "link", name: "7:30pm" },
    ]);
    expect(toolCall.resultText).toContain("## Seat map");
    expect(result.pageView).toContain("## Seat map");
    expect(result.snapshot?.url).toBe(`${shopUrl}/seats`);
  });

  it("composite select gates each click", async () => {
    const ctx = setup({
      pages: {
        "/": {
          title: "Tickets",
          elements: [
            { ref: "e1", role: "combobox", name: "Tickets" },
            { ref: "e2", role: "option", name: "1" },
          ],
        },
      },
      inputKinds: { Tickets: "combobox" },
    });
    const gateSpy = vi.spyOn(ctx.gate, "classifyStep");
    const { result } = await runOneAct(ctx, [{ action: "select", role: "combobox", name: "Tickets", value: "1" }]);
    expect(gateSpy.mock.calls.map((c) => (c[0] as { name?: string }).name)).toEqual(["Tickets", "1"]);
    expect(ctx.engine.ran).toEqual([
      { action: "click", role: "combobox", name: "Tickets" },
      { action: "click", role: "option", name: "1" },
    ]);
    expect(result.outcomes.every((o) => o.ok)).toBe(true);
  });

  it("route steps each pass the gate and stop in a look-up task when one needs approval", async () => {
    const ctx = setup({
      pages: {
        "/": {
          title: "Shop",
          elements: [
            { ref: "e1", role: "link", name: "Cart" },
            { ref: "e2", role: "button", name: "Place order" },
          ],
        },
      },
      scopeModel: "scope-test-model",
    });
    const skill = await ctx.store.skills.create({
      name: "checkout",
      goalPattern: "checkout",
      site: "127.0.0.1",
      parameters: [],
      steps: [
        { pathPattern: "/", step: { action: "click", role: "link", name: "Cart" } },
        { pathPattern: "/", step: { action: "click", role: "button", name: "Place order" } },
        { pathPattern: "/", step: { action: "click", role: "link", name: "Home" } },
      ],
    });
    const gateSpy = vi.spyOn(ctx.gate, "classifyStep");
    ctx.llm.queueJsonData({ scope: "lookup", confident: true });
    const { taskId, result, toolCall } = await runOneAct(
      ctx,
      [{ action: "route", skillId: skill.id, params: {} }],
      "What is in my cart?",
    );
    expect(gateSpy.mock.calls.map((c) => (c[0] as { name?: string }).name)).toEqual(["Cart", "Place order"]);
    expect(ctx.engine.ran.map((s) => ("name" in s ? s.name : s.action))).toEqual(["Cart"]);
    expect(result.stoppedReason).toContain("Blocked in a look-up task");
    expect(toolCall.isError).toBe(true);
    expect(ctx.store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toHaveLength(0);
  });

  it("banner rule skips a gated button", async () => {
    const banner = state(`${shopUrl}/checkout`, [
      { region: "popup", kind: "text", text: "We use cookies to improve your visit." },
      { region: "popup", kind: "control", ref: "e5", role: "button", name: "Accept all" },
      { region: "main", kind: "control", ref: "e6", role: "textbox", name: "Card number" },
    ], { moneyInPlay: true });
    const base = new DeterministicGate({ shopUrl });
    const gate: Gate = {
      classifyStep: (step, sig, url, facts) =>
        step.action === "click" && step.name === "Accept all"
          ? { needsApproval: true, level: "full", reason: "Money is in play on this page" }
          : base.classifyStep(step, sig, url, facts),
      checkOrigin: (u, a, o) => base.checkOrigin(u, a, o),
      buildApprovalSummary: (s, snap, f) => base.buildApprovalSummary(s, snap, f),
    };
    const ctx = setup({
      gate,
      pages: {
        "/": { title: "Home", elements: [] },
        "/checkout": {
          title: "Checkout",
          elements: [{ ref: "e5", role: "button", name: "Accept all", scope: "popup" }],
          pageState: banner,
        },
      },
      pageFacts: { moneyInPlay: true, moneySignals: ["card_field"] },
    });
    const { taskId, result } = await runOneAct(ctx, [{ action: "navigate", url: `${shopUrl}/checkout` }]);
    expect(ctx.store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toHaveLength(0);
    expect(ctx.engine.ran.map((s) => ("name" in s ? s.name : s.action))).not.toContain("Accept all");
    expect(result.outcomes.map((o) => o.ok)).toEqual([true]);
  });

  it("dismisses a cookie banner after a page load without a model call", async () => {
    const ctx = setup({
      pages: {
        "/": { title: "Home", elements: [] },
        "/films": {
          title: "Films",
          elements: [{ ref: "e5", role: "button", name: "Accept all" }],
          pageState: state(`${shopUrl}/films`, [
            { region: "popup", kind: "text", text: "This site uses cookies." },
            { region: "popup", kind: "control", ref: "e5", role: "button", name: "Accept all" },
            { region: "main", kind: "heading", text: "Now showing", level: 1 },
          ]),
        },
      },
    });
    const { toolCall, taskId } = await runOneAct(ctx, [{ action: "navigate", url: `${shopUrl}/films` }]);
    expect(ctx.engine.ran.map((s) => ("name" in s ? s.name : s.action))).toEqual(["navigate", "Accept all"]);
    // The very next model call already reads the dismissal in the act's result: no call was spent on it.
    expect(JSON.stringify(ctx.llm.callRequests[1].messages)).toContain("dismissed banner");
    expect(ctx.llm.jsonRequests.filter((r) => JSON.stringify(r).includes("Accept all"))).toHaveLength(0);
    expect((await ctx.store.toolCalls.listByTask(taskId))[0].toolName).toBe("act");
    expect(toolCall.resultText).toContain('dismissed banner: clicked button "Accept all"');
  });

  it("records settle timings per step", async () => {
    const started: SettleResult = {
      quietMs: 80,
      tookMs: 300,
      started: { urlChanged: true, requests: 2, loading: false },
      mutations: 30,
    };
    const ctx = setup({ settleResults: [started] });
    const { result } = await runOneAct(ctx, [{ action: "click", role: "link", name: "Showtimes" }]);
    expect(result.outcomes[0].settle).toMatchObject({ endedBy: expect.any(String), limitMs: 15_000 });
    expect(result.outcomes[0].line).toBe(`ok click "Showtimes" → went to ${shopUrl}/showtimes`);
    expect(result.outcomes[0].changed).toBe(true);
  });
});

describe("act primitive: composites and noise rules (pure)", () => {
  it("splits a custom select into two clicks, leaves a native one to the engine", () => {
    const step = { action: "select" as const, role: "combobox", name: "Tickets", value: "2" };
    expect(expandComposite(step, { inputKind: "combobox", elements: [] })).toEqual([
      { action: "click", role: "combobox", name: "Tickets" },
      { action: "click", role: "option", name: "2" },
    ]);
    expect(expandComposite(step, { inputKind: "native_select", elements: [] })).toBe("engine");
  });

  it("opens a non-native date picker, sets a native one directly", () => {
    const step = { action: "pick_date" as const, role: "button", name: "Date", date: "2026-12-18" };
    expect(expandComposite(step, { inputKind: "other", elements: [] })).toEqual([
      { action: "click", role: "button", name: "Date" },
    ]);
    expect(expandComposite(step, { inputKind: "native_date", elements: [] })).toBe("engine");
  });

  it("walks a calendar: the day when shown, else next month", () => {
    expect(nameMatchesDate("Friday, December 18, 2026", "2026-12-18")).toBe(true);
    expect(nameMatchesDate("18 Dec 2026", "2026-12-18")).toBe(true);
    expect(nameMatchesDate("December 8, 2026", "2026-12-18")).toBe(false);
    expect(nameMatchesDate("Choose Friday, December 18th, 2026", "2026-12-18")).toBe(true);
    expect(
      nextDatePickerStep("2026-12-18", [
        { ref: "a", role: "button", name: "Next month" },
        { ref: "b", role: "gridcell", name: "November 18, 2026" },
      ]),
    ).toEqual({ action: "click", role: "button", name: "Next month" });
    expect(
      nextDatePickerStep("2026-12-18", [{ ref: "b", role: "button", name: "December 18, 2026" }]),
    ).toEqual({ action: "click", role: "button", name: "December 18, 2026" });
    expect(nextDatePickerStep("2026-12-18", [])).toBeNull();
  });

  it("finds cookie buttons but leaves a plain Close on the page alone", () => {
    const cookie = state("https://x", [
      { region: "footer", kind: "text", text: "We use cookies" },
      { region: "footer", kind: "control", role: "button", name: "Accept All Cookies", ref: "e1" },
    ]);
    expect(findNoiseDismissal(cookie)).toEqual({ role: "button", name: "Accept All Cookies" });
    const page = state("https://x", [
      { region: "main", kind: "text", text: "Subscribe to our newsletter" },
      { region: "main", kind: "control", role: "button", name: "Close", ref: "e2" },
    ]);
    expect(findNoiseDismissal(page)).toBeNull();
    const ad = state("https://x", [
      { region: "ad", kind: "text", text: "cookies" },
      { region: "ad", kind: "control", role: "button", name: "Accept", ref: "e3" },
    ]);
    expect(findNoiseDismissal(ad)).toBeNull();
  });
});
