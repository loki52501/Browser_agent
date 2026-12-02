import { describe, expect, it } from "vitest";
import type { PageFacts, TargetFacts } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

const plainPage: PageFacts = { moneyInPlay: false, moneySignals: [] };

const buyNowTarget: TargetFacts = {
  kind: "post_submit",
  formMethod: "post",
  region: "main",
  matchedName: true,
  href: null,
  containerText: "Buy Now",
};

function setup(opts: {
  targetFacts?: Record<string, TargetFacts | Error>;
  pageFacts?: PageFacts | null | Error;
  elements?: Array<{ ref: string; role: string; name: string }>;
  pageText?: string;
  logs?: string[];
}) {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: {
      "/": {
        title: "Shop",
        elements: opts.elements ?? [
          { ref: "e1", role: "button", name: "Buy Now" },
          { ref: "e2", role: "link", name: "Cricket Bats" },
          { ref: "e3", role: "button", name: "Pay now" },
        ],
        pageText: opts.pageText ?? "Grade-A Bat",
      },
      "/bats": { title: "Cricket Bats", elements: [], pageText: "Bats" },
    },
    transitions: { "/|link|Cricket Bats": "/bats" },
    targetFacts: opts.targetFacts,
    pageFacts: opts.pageFacts,
  });
  const llm = new FakeLlm();
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    scopeModel: "scope-test-model",
    log: opts.logs ? (line) => opts.logs!.push(line) : undefined,
  });
  return { store, engine, llm, runner };
}

function queueClickThenGiveUp(llm: FakeLlm, role: string, name: string): void {
  llm.queueToolCall("act", { steps: [{ action: "click", role, name }] });
  llm.queueToolCall("finish", {
    status: "could_not",
    summary: "Stopped.",
    evidence: [],
  });
  llm.queueJsonData({ verdict: "met", reason: "ok" });
}

async function startTask(runner: TaskRunner, text: string): Promise<string> {
  const started = await runner.submitMessage({ channel: "telegram", text });
  return (started as { taskId: string }).taskId;
}

describe("runner gate facts and task scope", () => {
  it("a look-up task blocks a step that would need approval and creates no approval", async () => {
    const { store, llm, runner } = setup({
      targetFacts: { "Buy Now": buyNowTarget },
      pageFacts: plainPage,
    });
    llm.queueJsonData({ scope: "lookup", confident: true });
    queueClickThenGiveUp(llm, "button", "Buy Now");

    const taskId = await startTask(runner, "What does the Grade-A bat cost?");
    await runner.waitForIdle();

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(0);
    const act = (await store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act");
    expect(act?.resultText).toContain(
      'Blocked in a look-up task: "click button "Buy Now"" would need the owner\'s approval'
    );
    expect((await store.tasks.get(taskId))?.scope).toBe("lookup");
    const decisions = (act?.resultJson as { gateDecisions?: unknown[] }).gateDecisions;
    expect(decisions).toHaveLength(1);
  });

  it("an action task asks for approval and stores the decision facts", async () => {
    const { store, llm, runner } = setup({
      targetFacts: { "Buy Now": buyNowTarget },
      pageFacts: plainPage,
    });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Buy Now" }] });

    const taskId = await startTask(runner, "Buy the Grade-A bat");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].facts?.rule).toBe("lead-word-list");
    expect(approvals[0].facts?.elementKind).toBe("post_submit");
    expect(approvals[0].summary.endsWith("(amount not shown)")).toBe(true);

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("refuses a click inside an ad without asking", async () => {
    const { store, llm, runner } = setup({
      targetFacts: { "Buy Now": { ...buyNowTarget, region: "ad" } },
      pageFacts: plainPage,
    });
    llm.queueJsonData({ scope: "action", confident: true });
    queueClickThenGiveUp(llm, "button", "Buy Now");

    const taskId = await startTask(runner, "Buy the Grade-A bat");
    await runner.waitForIdle();

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(0);
    const act = (await store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act");
    expect(act?.isError).toBe(true);
    expect(act?.resultText).toContain("Clicking inside an ad is not allowed");
    expect(act?.resultText).toContain('Refused: "click button "Buy Now"" is inside an ad.');
    const decisions = (act?.resultJson as { gateDecisions?: Array<{ rule: string }> })
      .gateDecisions;
    expect(decisions?.[0]?.rule).toBe("ad-refused");
  });

  it("probes every click: a plain link click probes once and needs no approval", async () => {
    const { store, engine, llm, runner } = setup({ pageFacts: plainPage });
    llm.queueJsonData({ scope: "action", confident: true });
    queueClickThenGiveUp(llm, "link", "Cricket Bats");

    const taskId = await startTask(runner, "Show me cricket bats");
    await runner.waitForIdle();

    expect(engine.describeTargetCalls).toHaveLength(1);
    expect(engine.pageFactsCalls).toBe(1);
    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(0);
    const act = (await store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act");
    expect(act?.isError).toBe(false);
  });

  it("probe errors fall back to today's rules", async () => {
    const { store, llm, runner } = setup({
      targetFacts: { "Pay now": new Error("probe timeout") },
    });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Pay now" }] });

    const taskId = await startTask(runner, "Pay for my order");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].level).toBe("full");

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("owner messages only upgrade on a confident action", async () => {
    // First task: a confident action answer upgrades the scope.
    {
      const { store, llm, runner } = setup({ pageFacts: plainPage });
      llm.queueJsonData({ scope: "lookup", confident: true });
      llm.queueToolCall("ask_user", { question: "It is $129. Shall I book it?" });
      llm.queueJsonData({ scope: "action", confident: true });
      llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
      llm.queueJsonData({ verdict: "met", reason: "ok" });

      const taskId = await startTask(runner, "How much is the Grade-A bat?");
      await waitForCondition(async () => (await runner.status()).status === "waiting_user");
      await waitForCondition(async () => (await store.tasks.get(taskId))?.scope === "lookup");

      const res = await runner.submitMessage({ channel: "telegram", text: "yes, book it" });
      expect(res.action).toBe("answered_question");
      await runner.waitForIdle();
      await waitForCondition(async () => (await store.tasks.get(taskId))?.scope === "action");
    }

    // Second task: a look-up answer leaves the scope alone.
    {
      const { store, llm, runner } = setup({ pageFacts: plainPage });
      llm.queueJsonData({ scope: "lookup", confident: true });
      llm.queueToolCall("ask_user", { question: "It is $129. Shall I book it?" });
      llm.queueJsonData({ scope: "lookup", confident: true });
      llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
      llm.queueJsonData({ verdict: "met", reason: "ok" });

      const taskId = await startTask(runner, "How much is the Grade-A bat?");
      await waitForCondition(async () => (await runner.status()).status === "waiting_user");
      await waitForCondition(async () => (await store.tasks.get(taskId))?.scope === "lookup");

      await runner.submitMessage({ channel: "telegram", text: "just check, don't book" });
      await runner.waitForIdle();
      expect(llm.jsonRequests.filter((r) => r.schemaName === "task_scope")).toHaveLength(2);
      expect((await store.tasks.get(taskId))?.scope).toBe("lookup");
    }
  });
  it("a failed target probe never quotes another price from the page", async () => {
    const { store, llm, runner } = setup({
      targetFacts: { "Pay now": new Error("probe timeout") },
      pageFacts: plainPage,
      pageText: "Recommended: Gold Bat $499.00",
    });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Pay now" }] });

    const taskId = await startTask(runner, "Pay for my order");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].summary).not.toContain("$499.00");
    expect(approvals[0].summary.endsWith("(amount not shown)")).toBe(true);

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("answering a question returns promptly even when the scope model never answers", async () => {
    const { store, llm, runner } = setup({ pageFacts: plainPage });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("ask_user", { question: "It is $129. Shall I book it?" });
    llm.queueJson(() => new Promise<never>(() => undefined));
    llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const taskId = await startTask(runner, "How much is the Grade-A bat?");
    await waitForCondition(async () => (await runner.status()).status === "waiting_user");
    await waitForCondition(async () => (await store.tasks.get(taskId))?.scope === "lookup");

    const t0 = Date.now();
    const res = await runner.submitMessage({ channel: "telegram", text: "yes, book it" });
    expect(res.action).toBe("answered_question");
    expect(Date.now() - t0).toBeLessThan(7_000);

    // The lock is free again: other messages are handled.
    await runner.waitForIdle();
    expect((await store.tasks.get(taskId))?.scope).toBe("lookup");
  }, 15_000);

  it("a bare yes to a pending question is classified together with that question", async () => {
    const { store, llm, runner } = setup({ pageFacts: plainPage });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("ask_user", { question: "It is $129. Shall I book it?" });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const taskId = await startTask(runner, "How much is the Grade-A bat?");
    await waitForCondition(async () => (await runner.status()).status === "waiting_user");
    await waitForCondition(async () => (await store.tasks.get(taskId))?.scope === "lookup");

    const res = await runner.submitMessage({ channel: "telegram", text: "yes" });
    expect(res.action).toBe("answered_question");
    await runner.waitForIdle();

    const scopeRequests = llm.jsonRequests.filter((r) => r.schemaName === "task_scope");
    expect(scopeRequests).toHaveLength(2);
    expect(scopeRequests[1].prompt).toBe("Question: It is $129. Shall I book it?\nOwner's reply: yes");
    expect((await store.tasks.get(taskId))?.scope).toBe("action");
  });

  it("records probe status and time, and logs a failed probe", async () => {
    const logs: string[] = [];
    const { store, llm, runner } = setup({
      targetFacts: { "Pay now": new Error("probe boom") },
      pageFacts: plainPage,
      logs,
    });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Pay now" }] });

    const taskId = await startTask(runner, "Pay for my order");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].facts).toMatchObject({ targetProbe: "error", pageProbe: "ok" });
    expect(typeof approvals[0].facts?.probeMs).toBe("number");
    expect(logs.some((l) => l.includes("target probe error (probe boom)"))).toBe(true);
    expect(logs.some((l) => l.includes("page probe"))).toBe(false);

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("records a page probe timeout", async () => {
    const logs: string[] = [];
    const { store, engine, llm, runner } = setup({
      targetFacts: { "Buy Now": buyNowTarget },
      pageFacts: plainPage,
      logs,
    });
    engine.pageFacts = () => new Promise<never>(() => undefined);
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Buy Now" }] });

    const taskId = await startTask(runner, "Buy the Grade-A bat");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval", 6_000);

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals[0].facts).toMatchObject({ targetProbe: "ok", pageProbe: "timeout", moneyInPlay: null });
    expect(approvals[0].facts?.probeMs).toBeGreaterThanOrEqual(1_000);
    expect(logs.some((l) => l.includes("page probe timeout"))).toBe(true);

    await runner.cancelActive();
    await runner.waitForIdle();
  }, 15_000);

  it("records and logs why a probe gave no result", async () => {
    const logs: string[] = [];
    const { store, engine, llm, runner } = setup({ pageFacts: plainPage, logs });
    const withReasons = engine as unknown as Record<string, unknown>;
    withReasons.probeTarget = async () => ({ value: null, reason: "not-resolved", detail: 'ambiguous: button "Pay now"' });
    withReasons.probePage = async () => ({ value: null, reason: "eval-failed", detail: "boom" });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Pay now" }] });

    const taskId = await startTask(runner, "Pay for my order");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals[0].facts).toMatchObject({
      targetProbe: "error",
      targetProbeReason: "not-resolved",
      pageProbe: "error",
      pageProbeReason: "eval-failed",
    });
    expect(logs.some((l) => l.includes("target probe error (not-resolved: ambiguous: button \"Pay now\")"))).toBe(true);
    expect(logs.some((l) => l.includes("page probe error (eval-failed: boom)"))).toBe(true);

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("runs the target probe first and the page probe after it, never both at once", async () => {
    const { engine, llm, runner } = setup({ targetFacts: { "Buy Now": buyNowTarget }, pageFacts: plainPage });
    const events: string[] = [];
    const describe = engine.describeTarget.bind(engine);
    const page = engine.pageFacts.bind(engine);
    engine.describeTarget = async (step) => {
      events.push("target:start");
      await new Promise((r) => setTimeout(r, 50));
      events.push("target:end");
      return describe(step);
    };
    engine.pageFacts = async () => {
      events.push("page:start");
      await new Promise((r) => setTimeout(r, 50));
      events.push("page:end");
      return page();
    };
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Buy Now" }] });

    await startTask(runner, "Buy the Grade-A bat");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");
    expect(events.slice(0, 4)).toEqual(["target:start", "target:end", "page:start", "page:end"]);

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("aborts a target probe that ran out of time so the page probe is not stuck behind it", async () => {
    const logs: string[] = [];
    const { store, engine, llm, runner } = setup({ pageFacts: plainPage, logs });
    let aborted = false;
    (engine as unknown as Record<string, unknown>).probeTarget = (_step: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          aborted = true;
          resolve({ value: null, reason: "aborted" });
        });
      });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Buy Now" }] });

    const taskId = await startTask(runner, "Buy the Grade-A bat");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval", 8_000);

    expect(aborted).toBe(true);
    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals[0].facts).toMatchObject({ targetProbe: "timeout", pageProbe: "ok" });
    expect(approvals[0].facts?.probeMs).toBeLessThanOrEqual(4_500);

    await runner.cancelActive();
    await runner.waitForIdle();
  }, 15_000);
});
