import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import type { WebTools } from "../src/adapters/web/parallel";
import type { PageFacts, Snapshot, TargetFacts, ToolCallRecord } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";
import type { FakeEngineOptions } from "./fakes/engine";

const shopUrl = "http://127.0.0.1:4100";

const plainPage: PageFacts = { moneyInPlay: false, moneySignals: [] };
const buyNowTarget: TargetFacts = {
  kind: "post_submit",
  formMethod: "post",
  region: "main",
  matchedName: true,
  href: null,
  containerText: "Buy Now",
};

const webTools: WebTools = {
  search: async ({ queries }) => ({
    searchId: "s1",
    results: [{ url: `${shopUrl}/weather`, title: `Weather for ${queries[0]}`, excerpts: ["Forecast for Paris"] }],
  }),
  decide: async () => ({ answers: {}, citations: [] }),
  extract: async () => ({ extractId: "x1", results: [], errors: [], warnings: [], usage: [] }),
};

function setup(opts: { engine?: Partial<FakeEngineOptions>; scopeModel?: string; store?: FakeStore } = {}) {
  const store = opts.store ?? new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: {
      "/": { title: "Home", elements: [], pageText: "Start" },
      "/weather": {
        title: "Paris weather",
        elements: [
          { ref: "e1", role: "button", name: "Buy Now" },
          { ref: "e2", role: "link", name: "Tomorrow" },
        ],
        pageText: "Paris: 18°C, sunny",
      },
      "/check": { title: "Just a moment", elements: [], pageText: "Verify you are human" },
    },
    targetFacts: { "Buy Now": buyNowTarget },
    pageFacts: plainPage,
    ...opts.engine,
  });
  const llm = new FakeLlm();
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    webTools,
    detectVerificationGate: (snap: Snapshot) => (/verify you are human/i.test(snap.pageText ?? "") ? "Bot check" : null),
    ...(opts.scopeModel ? { scopeModel: opts.scopeModel } : {}),
  });
  return { store, engine, llm, runner };
}

function toolUse(name: string, input: Record<string, unknown>): LlmToolUse {
  return { id: randomUUID(), name, input };
}

function response(toolUses: LlmToolUse[]): LlmCallResponse {
  return {
    contentBlocks: [],
    text: "",
    toolUses,
    stopReason: "tool_use",
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "claude-opus",
  };
}

async function startTask(runner: TaskRunner, text: string): Promise<string> {
  const started = await runner.submitMessage({ channel: "telegram", text });
  return (started as { taskId: string }).taskId;
}

function scriptRow(rows: ToolCallRecord[]): ToolCallRecord {
  const row = rows.find((r) => r.toolName === "run_script");
  if (!row) throw new Error("no run_script row");
  return row;
}

const CLICK_BUY_THEN_TOMORROW = `
  const s = await search(["paris weather"]);
  await open(s.data.urls[0]);
  await act([{ action: "click", role: "button", name: "Buy Now" }]);
  await act([{ action: "click", role: "link", name: "Tomorrow" }]);
  return "done";`;

describe("run_script in the runner", () => {
  it("a weather look-up runs in one script turn and finish cites the script's observe", async () => {
    const { store, llm, runner } = setup();
    llm.queueCall(
      response([
        toolUse("reason", { kind: "criteria", text: "Paris temperature today" }),
        toolUse("run_script", {
          purpose: "Read the Paris forecast",
          code: `const s = await search(["paris weather today"]);
                 await open(s.data.urls[0]);
                 const page = await observe();
                 return { observeId: page.toolCallId, text: page.text };`,
        }),
      ])
    );
    let secondRequest: LlmCallRequest | null = null;
    llm.queueCall(async (req) => {
      secondRequest = req;
      const rows = await store.toolCalls.listByTask(taskId);
      const observe = rows.find((r) => r.toolName === "observe" && r.parentToolCallId)!;
      return response([
        toolUse("finish", {
          status: "done",
          summary: "Paris is 18°C and sunny.",
          evidence: [{ criterion: "Paris temperature today", toolCallId: observe.id, quote: "Paris: 18°C, sunny" }],
        }),
      ]);
    });
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const taskId = await startTask(runner, "What is the weather in Paris today?");
    await runner.waitForIdle();

    const task = await store.tasks.get(taskId);
    expect(task?.status).toBe("done");
    // The script's search, open and observe took one model turn; finish is the second.
    expect(llm.callRequests).toHaveLength(2);
    expect(task?.checkpoint.inflightScript).toBeUndefined();

    const rows = await store.toolCalls.listByTask(taskId);
    const script = scriptRow(rows);
    expect(script.resultJson?.status).toBe("ok");
    expect(script.resultJson?.primitiveCount).toBe(3);
    const children = rows.filter((r) => r.parentToolCallId === script.id);
    expect(children.map((r) => r.toolName)).toEqual(["web_search", "act", "observe"]);
    const finish = rows.find((r) => r.toolName === "finish");
    expect(finish?.resultJson?.accepted).toBe(true);

    // Children are stubs under the script's result, never tool results of their own.
    const blocks = secondRequest!.messages.flatMap((m) => m.content);
    const resultIds = blocks.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : []));
    const useIds = blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
    expect(resultIds).toEqual(useIds);
    for (const child of children) {
      expect(useIds).not.toContain(child.id);
      expect(JSON.stringify(secondRequest!.messages)).toContain(`[toolCallId: ${child.id}]`);
    }
    // The web search inside the script unlocked the browser tools for the next turn.
    expect(secondRequest!.tools.map((t) => t.name)).toContain("act");
  });

  it("a step the gate would ask approval for stops the script before it runs, with no approval", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueCall(response([toolUse("run_script", { purpose: "Buy", code: CLICK_BUY_THEN_TOMORROW })]));

    const taskId = await startTask(runner, "Buy the Paris forecast");
    await runner.waitForIdle();

    expect(engine.ran.map((s) => s.action)).toEqual(["navigate"]);
    expect(store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toHaveLength(0);

    const rows = await store.toolCalls.listByTask(taskId);
    const script = scriptRow(rows);
    expect(script.resultJson?.status).toBe("paused_for_approval");
    expect(script.resultJson?.step).toEqual({ action: "click", role: "button", name: "Buy Now" });
    expect(script.resultText).toContain("run exactly this step with act");
    const children = rows.filter((r) => r.parentToolCallId === script.id);
    expect(children.map((r) => r.toolName)).toEqual(["web_search", "act", "act"]);
    const pausedAct = children[2];
    expect(pausedAct.id).toBe(script.resultJson?.toolCallId);
    expect(pausedAct.resultJson?.approvalIds).toEqual([]);
    expect(pausedAct.resultText).toContain("needs the owner's approval");
  });

  it("in a look-up task a gated click stops the script as blocked", async () => {
    const { store, engine, llm, runner } = setup({ scopeModel: "scope-model" });
    llm.queueJsonData({ scope: "lookup", confident: true });
    llm.queueCall(response([toolUse("run_script", { purpose: "Look", code: CLICK_BUY_THEN_TOMORROW })]));

    const taskId = await startTask(runner, "What does the Paris forecast cost?");
    await runner.waitForIdle();

    expect(engine.ran.map((s) => s.action)).toEqual(["navigate"]);
    expect(store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toHaveLength(0);
    const script = scriptRow(await store.toolCalls.listByTask(taskId));
    expect(script.resultJson?.status).toBe("blocked");
    expect(String(script.resultJson?.reason)).toContain("Blocked in a look-up task");
    expect(script.isError).toBe(true);
  });

  it("a bot check stops the script as needs_handoff without creating a hand-off", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Read",
          code: `await search(["x"]); await open("${shopUrl}/check"); await observe(); return 1;`,
        }),
      ])
    );

    const taskId = await startTask(runner, "Read the page");
    await runner.waitForIdle();

    const rows = await store.toolCalls.listByTask(taskId);
    const script = scriptRow(rows);
    expect(script.resultJson?.status).toBe("needs_handoff");
    expect(rows.filter((r) => r.parentToolCallId === script.id).map((r) => r.toolName)).toEqual(["web_search", "act"]);
    expect(store.snapshotState().handoffs).toHaveLength(0);
    expect(engine.ran.map((s) => s.action)).toEqual(["navigate"]);
  });

  it("cancelling the task stops the script as cancelled", async () => {
    const { store, llm, runner } = setup();
    llm.queueCall(
      response([
        toolUse("run_script", { purpose: "Watch", code: `await search(["x"]); for (;;) { await sleep(20); await observe(); }` }),
      ])
    );
    const taskId = await startTask(runner, "Watch the page");
    const deadline = Date.now() + 3_000;
    while (!(await store.toolCalls.listByTask(taskId)).some((r) => r.toolName === "observe") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await runner.cancelActive();
    await runner.waitForIdle();

    expect((await store.tasks.get(taskId))?.status).toBe("cancelled");
    const script = scriptRow(await store.toolCalls.listByTask(taskId));
    expect(script.resultJson?.status).toBe("cancelled");
  });

  it("browser primitives refuse until the task has searched", async () => {
    const { store, engine, llm, runner } = setup();
    llm.queueCall(response([toolUse("run_script", { purpose: "Open", code: `await open("${shopUrl}/weather"); return 1;` })]));

    const taskId = await startTask(runner, "Open the weather");
    await runner.waitForIdle();

    const script = scriptRow(await store.toolCalls.listByTask(taskId));
    expect(script.resultJson?.status).toBe("error");
    expect(String(script.resultJson?.message)).toContain("open() needs a web search first");
    expect(engine.ran).toEqual([]);
  });

  it("a crash between the write-ahead and the engine reply resumes as outcome_unknown and does not re-run", async () => {
    const store1 = new FakeStore();
    let crashed: FakeStore | null = null;
    const first = setup({
      store: store1,
      engine: {
        stepHandler: (step) => {
          if (step.action === "navigate" && crashed === null) {
            crashed = store1.clone();
            throw new Error("Simulated process crash");
          }
        },
      },
    });
    first.llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Read the Paris forecast",
          code: `const s = await search(["paris weather"]); await open(s.data.urls[0]); return (await observe()).text;`,
        }),
      ])
    );
    const taskId = await startTask(first.runner, "What is the weather in Paris?");
    await first.runner.waitForIdle();

    const store2 = crashed!;
    const atCrash = await store2.tasks.get(taskId);
    expect(atCrash?.checkpoint.inflightScript).toBeDefined();
    expect(atCrash?.checkpoint.inflightStep?.step.action).toBe("navigate");

    const second = setup({ store: store2 });
    let resumedRequest: LlmCallRequest | null = null;
    second.llm.queueCall((req) => {
      resumedRequest = req;
      throw new Error("stop here");
    });
    await second.runner.resumePending();
    await second.runner.waitForIdle();

    // Nothing from the script ran again.
    expect(second.engine.ran).toEqual([]);
    const rows = await store2.toolCalls.listByTask(taskId);
    const script = scriptRow(rows);
    expect(script.id).toBe(atCrash?.checkpoint.inflightScript?.toolCallId);
    expect(script.resultJson?.status).toBe("outcome_unknown");
    expect(script.isError).toBe(true);
    const children = rows.filter((r) => r.parentToolCallId === script.id);
    expect(children.map((r) => [r.toolName, r.resultJson?.status ?? "ok"])).toEqual([
      ["web_search", "ok"],
      ["navigate", "outcome_unknown"],
    ]);
    const resumed = await store2.tasks.get(taskId);
    expect(resumed?.checkpoint.inflightScript).toBeUndefined();
    expect(resumed?.checkpoint.inflightStep).toBeNull();

    // The resumed prompt pairs every tool_result with a tool_use and shows the script as unknown.
    const blocks = resumedRequest!.messages.flatMap((m) => m.content);
    const resultIds = blocks.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : []));
    const useIds = blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
    expect(resultIds).toEqual(useIds);
    expect(useIds).toContain(script.id);
    for (const child of children) expect(useIds).not.toContain(child.id);
    expect(JSON.stringify(resumedRequest!.messages)).toContain("was not run again");
  });
});

describe("waitFor and loading pages in the runner", () => {
  it("waitFor resolves on the text, records how long it waited, and observe says the page is still loading", async () => {
    const spinner = { kind: "spinner" as const, detail: "div.progress-loading" };
    // The browser is already on the page, which still shows a spinner.
    const { store, llm, runner } = setup({
      engine: {
        initialUrl: `${shopUrl}/weather`,
        pages: { "/weather": { title: "Paris weather", elements: [], pageText: "Paris: 18°C, sunny", loadingSigns: [spinner] } },
      },
    });
    llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Wait for the forecast",
          code: `await search(["paris weather"]);
                 const w = await waitFor({ text: "sunny", upToMs: 5000 });
                 const page = await observe();
                 return { ready: w.data.ready, text: page.text };`,
        }),
      ])
    );
    const taskId = await startTask(runner, "What is the weather in Paris?");
    await runner.waitForIdle();

    const rows = await store.toolCalls.listByTask(taskId);
    const script = scriptRow(rows);
    expect(script.resultJson?.status).toBe("ok");
    expect(script.resultJson?.primitiveCount).toBe(3);
    const wait = rows.find((r) => r.toolName === "wait_for" && r.parentToolCallId === script.id)!;
    expect(wait.isError).toBe(false);
    expect(wait.resultJson).toMatchObject({ ready: true, endedBy: "done_signal", extendedMs: 0, stillLoading: ["div.progress-loading"] });
    expect(typeof wait.resultJson?.waitedMs).toBe("number");
    expect(wait.resultText).toMatch(/^ready: waited \d+\.\d s for "sunny" to show\.$/);

    const observe = rows.find((r) => r.toolName === "observe" && r.parentToolCallId === script.id)!;
    expect(observe.resultText.split("\n")[0]).toBe("Page still loading: div.progress-loading");
  });

  it("an act records how long it waited and how the wait ended", async () => {
    const { store, llm, runner } = setup();
    llm.queueCall(
      response([toolUse("run_script", { purpose: "Open", code: `const s = await search(["paris weather"]); await open(s.data.urls[0]); return 1;` })])
    );
    const taskId = await startTask(runner, "What is the weather in Paris?");
    await runner.waitForIdle();
    const rows = await store.toolCalls.listByTask(taskId);
    const act = rows.find((r) => r.toolName === "act")!;
    expect(act.resultJson).toMatchObject({ waitedMs: expect.any(Number), extendedMs: 0, endedBy: expect.any(String) });
  });

  it("waitFor needs text or gone", async () => {
    const { store, llm, runner } = setup();
    llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Wait",
          code: `await search(["paris weather"]); const w = await waitFor({}); return w.isError;`,
        }),
      ])
    );
    const taskId = await startTask(runner, "What is the weather in Paris?");
    await runner.waitForIdle();
    const rows = await store.toolCalls.listByTask(taskId);
    const wait = rows.find((r) => r.toolName === "wait_for")!;
    expect(wait).toMatchObject({ isError: true, resultText: "waitFor needs text (to appear) or gone (to disappear)" });
  });
});
