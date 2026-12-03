import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type {
  GateDecisionRecord,
  PageElement,
  PageFacts,
  PopupSummary,
  ScreenshotReason,
  TargetFacts,
} from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeAuth, FakeEngine, FakeLlm, FakeStore } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";
const screenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-runner-"));
afterAll(() => fs.rmSync(screenshotDir, { recursive: true, force: true }));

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
const moneyPage: PageFacts = { moneyInPlay: true, moneySignals: ["card field cc-number"] };
const canvas: TargetFacts = {
  kind: "script",
  href: null,
  formMethod: null,
  region: "aside",
  matchedName: false,
  containerText: "",
  label: "",
};
const amcPopup: PopupSummary = { label: "AMC Example 16", coverage: 0.7, scrollable: true, closeName: "Close" };

function setup(opts: {
  popups?: PopupSummary[];
  autoScreenshotReasons?: ScreenshotReason[];
  elements?: PageElement[];
  targetFacts?: Record<string, TargetFacts | Error>;
  pageFacts?: PageFacts | null | Error;
  pointFacts?: TargetFacts | Error | null;
  screenshotSize?: { width: number; height: number };
} = {}) {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: {
      "/": {
        title: "Showtimes",
        elements: opts.elements ?? [
          { ref: "e1", role: "button", name: "Check Seats" },
          { ref: "e2", role: "button", name: "Preview" },
        ],
        pageText: "Avengers: Doomsday showtimes",
        ...(opts.popups ? { popups: opts.popups } : {}),
        ...(opts.autoScreenshotReasons ? { autoScreenshotReasons: opts.autoScreenshotReasons } : {}),
      },
    },
    viewport: { width: 1280, height: 800 },
    targetFacts: opts.targetFacts,
    pageFacts: opts.pageFacts === undefined ? plainPage : opts.pageFacts,
    pointFacts: opts.pointFacts === undefined ? canvas : opts.pointFacts,
    screenshotSize: opts.screenshotSize,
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
    screenshotDir,
  });
  return { store, engine, llm, runner };
}

function queueFinish(llm: FakeLlm): void {
  llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
  llm.queueJsonData({ verdict: "met", reason: "ok" });
}

async function startTask(runner: TaskRunner, text: string): Promise<string> {
  const started = await runner.submitMessage({ channel: "telegram", text });
  return (started as { taskId: string }).taskId;
}

async function toolCalls(store: FakeStore, taskId: string, name: string) {
  return (await store.toolCalls.listByTask(taskId)).filter((t) => t.toolName === name);
}

const clickAt = (x: number, y: number, describe: string) => ({ steps: [{ action: "click_at", x, y, describe }] });

describe("runner: automatic look screenshots", () => {
  it("look adds a screenshot when the engine finds a pop-up, without being asked", async () => {
    const { store, engine, llm, runner } = setup({ popups: [amcPopup], autoScreenshotReasons: ["popup-open"] });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", {});
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.snapshotCalls[0]).toMatchObject({ screenshot: "auto", lastClickCovered: false });
    const [look] = await toolCalls(store, taskId, "look");
    expect(look.screenshotPath).not.toBeNull();
    expect(look.resultText).toContain("Screenshot attached (pop-up open)");
  });

  it("look with includeScreenshot asks for one always", async () => {
    const { engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    queueFinish(llm);

    await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.snapshotCalls[0]).toMatchObject({ screenshot: "always" });
  });

  it("a covered click makes the next look take a screenshot", async () => {
    const { engine, llm, runner } = setup({
      targetFacts: {
        Preview: { kind: "script", href: null, formMethod: null, region: "main", matchedName: false, containerText: "Preview" },
      },
    });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Preview" }] });
    llm.queueToolCall("look", {});
    queueFinish(llm);

    await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran.map((s) => s.action)).toEqual(["click"]);
    expect(engine.snapshotCalls.at(-1)).toMatchObject({ screenshot: "auto", lastClickCovered: true });
  });
});

describe("runner: click_at against the newest screenshot only", () => {
  it("click_at without a screenshot is refused and nothing is clicked", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("act", clickAt(10, 10, "seat"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([]);
    expect(engine.probePointCalls).toEqual([]);
    const [actCall] = await toolCalls(store, taskId, "act");
    expect(actCall.isError).toBe(true);
    expect(actCall.resultText).toContain("Call look first");
  });

  it("click_at after any step since the screenshot is refused", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", { steps: [{ action: "scroll", direction: "down" }] });
    llm.queueToolCall("act", clickAt(10, 10, "seat"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran.map((s) => s.action)).toEqual(["scroll"]);
    const lastAct = (await toolCalls(store, taskId, "act")).at(-1)!;
    expect(lastAct.resultText).toContain("Call look again before click_at");
  });

  it("click_at after a navigate since the screenshot is refused", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("navigate", { url: `${shopUrl}/` });
    llm.queueToolCall("act", clickAt(10, 10, "seat"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    // The legacy navigate now runs as an act step; the point click never reaches the engine.
    expect(engine.ran).toEqual([{ action: "navigate", url: `${shopUrl}/` }]);
    const lastAct = (await toolCalls(store, taskId, "act")).at(-1)!;
    expect(lastAct.resultText).toContain("Call look again before click_at");
  });

  it("click_at scales model-image pixels to page pixels", async () => {
    // A 2560 x 1600 screenshot is shown to the model as 2420 x 1512 (28-px patches, 4,784 visual tokens).
    const { store, engine, llm, runner } = setup({ screenshotSize: { width: 2560, height: 1600 } });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(1210, 756, "free seat C4"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.probePointCalls[0]).toEqual({ point: { x: 640, y: 400 }, describe: "free seat C4" });
    expect(engine.ran[0]).toEqual({ action: "click_at", x: 640, y: 400, describe: "free seat C4" });
    const [actCall] = await toolCalls(store, taskId, "act");
    const json = actCall.resultJson as { outcomes: Array<{ step: unknown }>; gateDecisions: GateDecisionRecord[] };
    expect(json.outcomes[0].step).toEqual({ action: "click_at", x: 640, y: 400, describe: "free seat C4" });
    expect(json.gateDecisions[0].point).toEqual({ x: 640, y: 400, describe: "free seat C4" });
  });

  it("a point scroll scales model-image pixels to page pixels", async () => {
    const { engine, llm, runner } = setup({ screenshotSize: { width: 2560, height: 1600 } });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", { steps: [{ action: "scroll", direction: "down", target: { x: 1210, y: 756 } }] });
    queueFinish(llm);

    await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toHaveLength(1);
    expect((engine.ran[0] as { target?: unknown }).target).toEqual({ x: 640, y: 400 });
  });

  it("a point scroll without a screenshot is refused and nothing scrolls", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("act", { steps: [{ action: "scroll", direction: "down", target: { x: 10, y: 10 } }] });
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([]);
    const [actCall] = await toolCalls(store, taskId, "act");
    expect(actCall.isError).toBe(true);
    expect(actCall.resultText).toContain("Call look first");
  });

  it("a point scroll after any step since the screenshot is refused", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", { steps: [{ action: "scroll", direction: "down" }] });
    llm.queueToolCall("act", { steps: [{ action: "scroll", direction: "down", target: { x: 10, y: 10 } }] });
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([{ action: "scroll", direction: "down" }]);
    const lastAct = (await toolCalls(store, taskId, "act")).at(-1)!;
    expect(lastAct.isError).toBe(true);
    expect(lastAct.resultText).toContain("Call look again before a point scroll");
  });

  it("a named scroll target reaches the engine unchanged without a screenshot", async () => {
    const { engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("act", {
      steps: [{ action: "scroll", direction: "down", target: { role: "dialog", name: "Seat map" } }],
    });
    queueFinish(llm);

    await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([
      { action: "scroll", direction: "down", target: { role: "dialog", name: "Seat map" } },
    ]);
  });

  it("click_at on an unreadable spot runs in a look-up task", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(10, 10, "free seat C4"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran.map((s) => s.action)).toEqual(["click_at"]);
    const [actCall] = await toolCalls(store, taskId, "act");
    const json = actCall.resultJson as { gateDecisions: GateDecisionRecord[] };
    expect(json.gateDecisions[0]).toMatchObject({
      rule: "point-unreadable-no-money",
      targetProbe: "ok",
      point: { x: 10, y: 10, describe: "free seat C4" },
    });
    expect(store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toEqual([]);
  });

  it("click_at where the point probe reads nothing needs full approval", async () => {
    const { store, engine, llm, runner } = setup({ pointFacts: null });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(10, 10, "free seat C4"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([]);
    const [actCall] = await toolCalls(store, taskId, "act");
    expect(actCall.resultText).toContain("Blocked in a look-up task");
    expect((actCall.resultJson as { gateDecisions: GateDecisionRecord[] }).gateDecisions[0].rule).toBe("point-no-facts");
  });

  it("click_at with money in play is blocked in a look-up task", async () => {
    const { store, engine, llm, runner } = setup({ pageFacts: moneyPage });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(10, 10, "free seat C4"));
    queueFinish(llm);

    const taskId = await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([]);
    const [actCall] = await toolCalls(store, taskId, "act");
    expect(actCall.resultText).toContain("Blocked in a look-up task");
    expect(store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toEqual([]);
  });

  it("click_at with money in play asks full approval in an action task", async () => {
    const { store, engine, llm, runner } = setup({ pageFacts: moneyPage });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(10, 10, "free seat C4"));

    const taskId = await startTask(runner, "Book seat C4 at 4:45p");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");

    expect(engine.ran).toEqual([]);
    const approvals = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].level).toBe("full");
    expect(approvals[0].facts?.rule).toBe("money-in-play");

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("a look without a screenshot clears the stamp", async () => {
    const { engine, llm, runner } = setup();
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("look", {});
    llm.queueToolCall("act", clickAt(10, 10, "x seat"));
    queueFinish(llm);

    await startTask(runner, "Which seats are free at 4:45p?");
    await runner.waitForIdle();

    expect(engine.ran).toEqual([]);
  });

  it("the point probe and the click see the same page pixels after an approval", async () => {
    // Guard: approved click_at runs with the CSS-pixel step stored on the approval.
    const { store, engine, llm, runner } = setup({ pageFacts: moneyPage, screenshotSize: { width: 2560, height: 1600 } });
    llm.queueJsonData({ scope: "action", confident: true });
    llm.queueToolCall("look", { includeScreenshot: true });
    llm.queueToolCall("act", clickAt(1210, 756, "free seat C4"));

    const taskId = await startTask(runner, "Book seat C4 at 4:45p");
    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");
    const [approval] = store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approval.step).toEqual({ action: "click_at", x: 640, y: 400, describe: "free seat C4" });

    await runner.cancelActive();
    await runner.waitForIdle();
  });

  it("an approved click_at resumed after a restart is not run blind: the agent must look again", async () => {
    // Spec §8a: a point is refused once its screenshot may be stale; after a restart
    // nothing shows the page is still the one the owner approved a click on.
    const store1 = new FakeStore();
    const auth1 = new FakeAuth({ store: store1, initialPasscode: "2468", initialTotpCode: "112233" });
    const pages = {
      "/": { title: "Seats", elements: [], pageText: "Seat map" },
    };
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages,
      viewport: { width: 1280, height: 800 },
      pageFacts: moneyPage,
      pointFacts: canvas,
    });
    const llm1 = new FakeLlm();
    llm1.queueJsonData({ scope: "action", confident: true });
    llm1.queueToolCall("look", { includeScreenshot: true });
    llm1.queueToolCall("act", clickAt(10, 10, "free seat C4"));
    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      auth: auth1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      scopeModel: "scope-test-model",
      screenshotDir,
    });
    const taskId = await startTask(runner1, "Book seat C4 at 4:45p");
    await waitForCondition(async () => (await runner1.status()).status === "waiting_approval");
    const approvalId = (await runner1.status()).pendingApprovalId!;

    // Restart while waiting for the approval.
    const store2 = store1.clone();
    const auth2 = new FakeAuth({ store: store2, initialPasscode: "2468", initialTotpCode: "112233" });
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages,
      viewport: { width: 1280, height: 800 },
      pageFacts: moneyPage,
      pointFacts: canvas,
    });
    const llm2 = new FakeLlm();
    llm2.queueJsonData({ scope: "action", confident: true });
    queueFinish(llm2);
    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      auth: auth2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      scopeModel: "scope-test-model",
      screenshotDir,
    });
    await runner2.resumePending();
    expect((await runner2.status()).status).toBe("waiting_approval");
    const dec = await runner2.submitApprovalDecision({
      approvalId,
      decision: "approve",
      passcode: "2468",
      secondFactorCode: "112233",
    });
    expect(dec.ok).toBe(true);
    await runner2.waitForIdle();

    expect(engine2.ran).toEqual([]);
    const acts = (await store2.toolCalls.listByTask(taskId)).filter((t) => t.toolName === "act");
    const last = acts.at(-1)!;
    expect(last.isError).toBe(true);
    expect(last.resultText).toContain("Call look again before click_at");
  });
});
