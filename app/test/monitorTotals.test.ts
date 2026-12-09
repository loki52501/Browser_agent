import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { DefaultEpisodeWriter } from "../src/model/memory/episodes";
import { PostTaskLearner } from "../src/model/memory/learning";
import type { Store } from "../src/model/store/Store";
import type { SpanRecord } from "../src/model/telemetry";
import { createMonitor, type Monitor } from "../src/monitor";
import { reattachOrphans, summarize } from "../src/monitor/summary";
import { DeterministicGate } from "../src/runner/gate";
import { OutboxWorker } from "../src/runner/outbox";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}

function lastToolCallId(req: LlmCallRequest, name: string): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    for (const b of req.messages[i].content) if (b.type === "tool_use" && b.name === name) return b.id;
  }
  throw new Error(`no ${name}`);
}

function call(toolUses: LlmToolUse[]): LlmCallResponse {
  return {
    contentBlocks: [],
    text: "",
    toolUses,
    stopReason: "tool_use",
    usage: { inputTokens: 1500, outputTokens: 120, cacheReadTokens: 6000, cacheWriteTokens: 400 },
    durationMs: 4,
    model: "claude-opus-5-5",
  };
}

/** A look-up that searches, notes, observes and finishes done; the verifier agrees. */
function scriptedLead(): FakeLlm {
  const llm = new FakeLlm();
  llm.queueCall(() => call([{ id: randomUUID(), name: "web_search", input: { queries: ["ball price"] } }, { id: randomUUID(), name: "reason", input: { kind: "criteria", text: "Ball price" } }]));
  llm.queueCall(() => call([{ id: randomUUID(), name: "observe", input: {} }]));
  llm.queueCall((req) =>
    call([
      {
        id: randomUUID(),
        name: "finish",
        input: { status: "done", summary: "The ball is $25.", evidence: [{ criterion: "Ball price", toolCallId: lastToolCallId(req, "observe"), quote: "Ball $25" }] },
      },
    ])
  );
  llm.queueJsonData({ verdict: "met", reason: "ok" }, { inputTokens: 300, outputTokens: 20 });
  return llm;
}

function makeRunner(store: Store, monitor: Monitor, llm: FakeLlm, extra: Partial<ConstructorParameters<typeof TaskRunner>[0]> = {}) {
  const engine = new FakeEngine({ initialUrl: `${shopUrl}/`, pages: { "/": { title: "Shop", elements: [], pageText: "Ball $25" } } });
  return new TaskRunner({
    store,
    engine: monitor.engine(engine),
    llm: monitor.llm(llm),
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    webTools: monitor.web(new FakeWebTools({ search: () => ({ results: [{ url: `${shopUrl}/`, title: "Shop", excerpts: ["Ball $25"] }] }) })),
    telemetry: monitor.telemetry,
    ...extra,
  });
}

async function deliverAll(store: Store, monitor: Monitor): Promise<void> {
  const outbox = new OutboxWorker({ store, telemetry: monitor.telemetry });
  outbox.registerSender({ channel: "telegram", isConfigured: () => true, sendText: async () => undefined });
  await outbox.dispatchOnce();
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("trace totals", () => {
  it("writes a summary for a finished task whose totals equal its spans and its app rows", async () => {
    const store = new FakeStore();
    const monitor = createMonitor({ env: {}, store, codeVersion: "abc1234", settings: () => ({ plannerModel: "claude-opus-5-5" }) });
    const runner = makeRunner(store, monitor, scriptedLead());
    const started = await runner.submitMessage({ channel: "telegram", text: "How much is the ball?" });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();
    await deliverAll(store, monitor);
    await monitor.flush();

    const spans = await store.telemetry.listSpans(taskId);
    const summary = (await store.telemetry.getSummary(taskId))!;
    const llm = spans.filter((s) => s.kind === "llm");
    expect(summary).toMatchObject({ traceId: taskId, taskId, channel: "telegram", goal: "How much is the ball?", status: "done", codeVersion: "abc1234" });
    expect(summary.settings).toEqual({ plannerModel: "claude-opus-5-5" });
    expect(summary.llmCalls).toBe(llm.length);
    expect(summary.toolCalls).toBe(spans.filter((s) => s.kind === "tool").length);
    expect(summary.tokens.input).toBe(sum(llm.map((s) => s.tokens!.input)));
    expect(summary.tokens.cacheRead).toBe(sum(llm.map((s) => s.tokens!.cacheRead)));
    expect(summary.costUsd).toBeCloseTo(sum(llm.map((s) => s.costUsd ?? 0)), 10);
    expect(summary.workMs).toBe(sum(spans.map((s) => s.selfMs)));
    expect(sum(Object.values(summary.layerMs))).toBe(summary.workMs);
    expect(summary.turns).toBe(3);
    expect(summary.answerMs).not.toBeNull();
    expect(summary.firstUpdateMs).toBe(summary.answerMs);

    // The same totals as the app's own rows for this task.
    const llmRows = await store.llmCalls.listByTask(taskId);
    const toolRows = await store.toolCalls.listByTask(taskId);
    expect(llm.filter((s) => s.agent === "lead" && ["loop", "completion_check"].includes(s.name))).toHaveLength(llmRows.length);
    expect(sum(llm.map((s) => s.tokens!.output))).toBe(sum(llmRows.map((r) => r.outputTokens)));
    expect(spans.filter((s) => s.kind === "tool").map((s) => s.ref?.id).sort()).toEqual(toolRows.map((r) => r.id).sort());
    await monitor.stop();
  });

  it("costs the calls made after the answer apart", async () => {
    const store = new FakeStore();
    const monitor = createMonitor({ env: {}, store, codeVersion: "abc1234" });
    const memoryLlm = new FakeLlm()
      .queueJsonData({ summary: "Found the ball price.", whatWorked: [], whatFailed: [] }, { inputTokens: 2000, outputTokens: 100 })
      .queueJsonData({ summary: "Found the ball price.", whatWorked: [], whatFailed: [] }, { inputTokens: 2000, outputTokens: 100 })
      .queueJsonData({ usedEntryIds: [], helpedEntryIds: [], failedEntryIds: [], proposals: [] }, { inputTokens: 3000, outputTokens: 50 });
    const completer = monitor.llm(memoryLlm);
    const episodes = new DefaultEpisodeWriter({ store, completer });
    const runner = makeRunner(store, monitor, scriptedLead(), {
      episodes,
      learner: new PostTaskLearner({ store, completer, episodeWriter: episodes }),
    });
    const started = await runner.submitMessage({ channel: "telegram", text: "How much is the ball?" });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();
    await monitor.flush();

    const spans = await store.telemetry.listSpans(taskId);
    const after = spans.filter((s) => s.kind === "llm" && s.phase === "after_answer");
    const answer = spans.filter((s) => s.kind === "llm" && s.phase === "answer");
    expect(after.map((s) => s.name).sort()).toEqual(expect.arrayContaining(["episode.task", "learning"]));
    const summary = (await store.telemetry.getSummary(taskId))!;
    expect(summary.afterAnswerCostUsd).toBeCloseTo(sum(after.map((s) => s.costUsd ?? 0)), 10);
    expect(summary.afterAnswerCostUsd).toBeGreaterThan(0);
    expect(summary.costUsd).toBeCloseTo(sum(answer.map((s) => s.costUsd ?? 0)), 10);
    await monitor.stop();
  });

  it("splits a span's own time between its layer and the store", () => {
    const base = { traceId: "t", userId: null, parentSpanId: null, agent: "lead", phase: "answer", status: "ok", error: null, startedAt: 0, model: null, providerId: null, tokens: null, costUsd: null, site: null, ref: null, hasPayload: false } as const;
    const spans: SpanRecord[] = [
      { ...base, spanId: "root", kind: "task", layer: "runner", name: "g", durationMs: 1000, selfMs: 100, attrs: { storeMs: 30, storeCalls: 3 } },
      { ...base, spanId: "a", parentSpanId: "root", kind: "llm", layer: "ai", name: "loop", durationMs: 600, selfMs: 600, attrs: {} },
      { ...base, spanId: "b", parentSpanId: "root", kind: "tool", layer: "tools", name: "act", durationMs: 300, selfMs: 300, attrs: { storeMs: 500 } },
    ];
    const s = summarize({ traceId: "t", spans, task: null, approvals: [], handoffs: [], outbox: [], now: 5000 });
    expect(s.layerMs).toEqual({ channel: 0, ai: 600, tools: 0, store: 330, owner: 0, runner: 70 });
    expect(s.workMs).toBe(1000);
  });
});

describe("kill and resume", () => {
  it("keeps one trace across a restart, with no duplicate spans, orphans re-attached when read", async () => {
    const store1 = new FakeStore();
    const monitor1 = createMonitor({ env: {}, store: store1, codeVersion: "v1" });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("reason", { kind: "criteria", text: "Shoe size recorded" });
    llm1.queueToolCall("ask_user", { question: "What size?" });
    const runner1 = makeRunner(store1, monitor1, llm1);
    const started = await runner1.submitMessage({ channel: "telegram", text: "Check running shoes" });
    const taskId = (started as { taskId: string }).taskId;
    await until(async () => (await store1.tasks.get(taskId))?.status === "waiting_user");
    await monitor1.flush();

    // The process dies here: the open spans (the task, the turn, the wait) are lost.
    const store2 = store1.clone();
    await runner1.cancelActive();
    await runner1.waitForIdle();
    const before = await store2.telemetry.listSpans(taskId);
    expect(before.length).toBeGreaterThan(0);
    expect(before.some((s) => s.kind === "task")).toBe(false);

    const monitor2 = createMonitor({ env: {}, store: store2, codeVersion: "v2" });
    const llm2 = new FakeLlm();
    llm2.queueToolCall("observe", {});
    llm2.queueCall((req) =>
      call([{ id: randomUUID(), name: "finish", input: { status: "done", summary: "Size 10.", evidence: [{ criterion: "Shoe size recorded", toolCallId: lastToolCallId(req, "observe"), quote: "Ball $25" }] } }])
    );
    llm2.queueJsonData({ verdict: "met", reason: "ok" });
    const runner2 = makeRunner(store2, monitor2, llm2);
    await runner2.resumePending();
    await runner2.answerQuestion(taskId, "Size 10");
    await runner2.waitForIdle();
    await monitor2.flush();

    const spans = await store2.telemetry.listSpans(taskId);
    expect(new Set(spans.map((s) => s.spanId)).size).toBe(spans.length);
    for (const s of before) expect(spans.some((x) => x.spanId === s.spanId)).toBe(true);
    const roots = spans.filter((s) => s.kind === "task");
    expect(roots).toHaveLength(1);
    expect(roots[0].attrs).toMatchObject({ resumed: true, resumedFrom: "waiting_user", codeVersion: "v2" });
    expect((await store2.telemetry.getSummary(taskId))?.status).toBe("done");

    const tree = reattachOrphans(spans);
    const ids = new Set(tree.map((s) => s.spanId));
    const loose = tree.filter((s) => s.parentSpanId !== null && !ids.has(s.parentSpanId));
    expect(loose).toEqual([]);
    expect(tree.filter((s) => s.attrs.reattached === true).length).toBeGreaterThan(0);
    await monitor1.stop();
    await monitor2.stop();
  });
});

async function runScripted(monitor: Monitor, store: FakeStore) {
  const runner = makeRunner(store, monitor, scriptedLead());
  const started = await runner.submitMessage({ channel: "telegram", text: "How much is the ball?" });
  const taskId = (started as { taskId: string }).taskId;
  await runner.waitForIdle();
  await monitor.flush();
  const task = await store.tasks.get(taskId);
  const rows = await store.toolCalls.listByTask(taskId);
  return { task, tools: rows.map((r) => [r.toolName, r.isError]), llm: (await store.llmCalls.listByTask(taskId)).length };
}

describe("harmless", () => {
  it("with MONITOR=off the same run writes nothing and ends the same", async () => {
    const onStore = new FakeStore();
    const offStore = new FakeStore();
    const on = await runScripted(createMonitor({ env: {}, store: onStore, codeVersion: "x" }), onStore);
    const offMonitor = createMonitor({ env: { MONITOR: "off" }, store: offStore, codeVersion: "x" });
    expect(offMonitor.mode).toBe("off");
    const off = await runScripted(offMonitor, offStore);

    expect(off.task?.status).toBe("done");
    expect([off.task?.status, off.task?.turnCount, off.tools, off.llm]).toEqual([on.task?.status, on.task?.turnCount, on.tools, on.llm]);
    expect(offStore.snapshotState().telemetry).toEqual({ spans: [], payloads: [], summaries: [], metrics: [] });
    expect(onStore.snapshotState().telemetry.spans.length).toBeGreaterThan(0);
  });

  it("a store that throws on every telemetry write changes nothing", async () => {
    const store = new FakeStore();
    store.telemetry.write = async () => {
      throw new Error("disk full");
    };
    store.telemetry.upsertSummary = async () => {
      throw new Error("disk full");
    };
    const monitor = createMonitor({ env: {}, store, codeVersion: "x" });
    const result = await runScripted(monitor, store);
    expect(result.task?.status).toBe("done");
    expect(result.tools.map(([name]) => name)).toEqual(["web_search", "reason", "observe", "finish"]);
    await monitor.stop();
  });
});
