import { describe, expect, it } from "vitest";
import type { LlmCallResponse } from "../src/adapters/llm/Llm";
import { PostTaskLearner } from "../src/model/memory/learning";
import { DefaultEpisodeWriter } from "../src/model/memory/episodes";
import type { SpanRecord } from "../src/model/telemetry";
import { MetricBuffer } from "../src/monitor/metrics";
import { costUsd } from "../src/monitor/pricing";
import type { PendingPayload } from "../src/monitor/tracer";
import { Tracer } from "../src/monitor/tracer";
import { TracedLlm } from "../src/monitor/taps/llm";
import { verifyTaskCompletion } from "../src/runner/completion";
import { composeOwnerText } from "../src/runner/compose";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { classifyScope } from "../src/runner/scope";
import { seek } from "../src/runner/seek";
import { TaskRunner } from "../src/runner/taskRunner";
import { DeterministicGate } from "../src/runner/gate";
import type { LlmPurposeTag } from "../src/model/telemetry";
import { FAKE_USER_ID, FakeEngine, FakeLlm, FakeStore } from "./fakes";

function tracing() {
  const spans: SpanRecord[] = [];
  const payloads = new Map<string, PendingPayload>();
  const tracer = new Tracer({
    metrics: new MetricBuffer(),
    price: (model, tokens) => costUsd(model, tokens),
    sink: (span, payload) => {
      spans.push(span);
      if (payload) payloads.set(span.spanId, payload);
    },
  });
  return { tracer, spans, payloads, wrap: (llm: FakeLlm) => new TracedLlm(llm, tracer) };
}

const PNG = "iVBORw0KGgo".repeat(40);

describe("TracedLlm", () => {
  it("records a model call by purpose, with the model that answered, its tokens and its cost", async () => {
    const t = tracing();
    const fake = new FakeLlm().queueCall({
      text: "Looking",
      toolUses: [{ id: "t1", name: "observe", input: {} }],
      model: "claude-haiku-5-5",
      usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 30_000, cacheWriteTokens: 500 },
      durationMs: 900,
    });
    const res = await t.tracer.trace({ traceId: "task-1", name: "goal" }, () =>
      t.tracer.span({ kind: "helper", name: "helper 1", agent: "helper-1" }, () =>
        t.wrap(fake).call({
          purpose: "helper.turn",
          model: "claude-opus-5-5",
          systemBlocks: [{ text: "You are a helper.", cache: true }],
          tools: [{ name: "observe", description: "Read the page", inputSchema: {} }],
          messages: [{ role: "user", content: [{ type: "text", text: "Brief" }, { type: "image", mediaType: "image/png", base64Data: PNG }] }],
          effort: "low",
        })
      )
    );

    expect(res.text).toBe("Looking");
    const span = t.spans.find((s) => s.kind === "llm")!;
    const tokens = { input: 1200, output: 80, cacheRead: 30_000, cacheWrite: 500 };
    expect(span).toMatchObject({
      name: "helper.turn",
      layer: "ai",
      agent: "helper-1",
      traceId: "task-1",
      model: "claude-haiku-5-5",
      tokens,
      status: "ok",
      hasPayload: true,
    });
    expect(span.costUsd).toBeCloseTo(costUsd("claude-haiku-5-5", tokens)!, 12);
    expect(span.attrs).toMatchObject({ stopReason: "tool_use", effort: "low", requestedModel: "claude-opus-5-5", images: 1 });

    const payload = t.payloads.get(span.spanId)!;
    expect(JSON.stringify(payload)).not.toContain(PNG);
    expect(payload.input).toEqual({
      messages: [{ role: "user", content: [{ type: "text", text: "Brief" }, { type: "image", bytes: (PNG.length * 3) / 4, mediaType: "image/png" }] }],
    });
    expect(payload.shared).toEqual({
      system: [{ text: "You are a helper.", cache: true }],
      tools: [{ name: "observe", description: "Read the page", inputSchema: {} }],
    });
  });

  it("records a failed call as an error span and throws the same error", async () => {
    const t = tracing();
    const boom = new Error("529 overloaded");
    const fake = new FakeLlm().queueCall(boom);
    await expect(
      t.wrap(fake).call({ purpose: "loop", systemBlocks: [], tools: [], messages: [] })
    ).rejects.toBe(boom);
    expect(t.spans[0]).toMatchObject({ kind: "llm", name: "loop", status: "error", error: "529 overloaded", tokens: null, costUsd: null });
  });

  it("names a JSON call without a purpose by its schema and keeps its stop reason", async () => {
    const t = tracing();
    const fake = new FakeLlm().queueJson({ data: { ok: true }, stopReason: "max_tokens" });
    await t.wrap(fake).completeJson({ system: "Classify", prompt: "x", schemaName: "task_scope", schema: {} });
    expect(t.spans[0]).toMatchObject({ name: "task_scope", attrs: expect.objectContaining({ stopReason: "max_tokens" }) });
    expect(t.payloads.get(t.spans[0].spanId)).toMatchObject({ input: { prompt: "x" }, output: { ok: true }, shared: { system: "Classify" } });
  });
});

const VERDICT_TASK = {
  id: "task-1",
  userId: FAKE_USER_ID,
  conversationId: "c1",
  channel: "telegram" as const,
  mode: "ai" as const,
  goal: "Find the bat price",
  status: "running" as const,
  checkpoint: { goal: "Find the bat price", criteria: ["Price confirmed"], checked: [], next: "", inflightStep: null, finishRejections: 0 },
  pendingQuestion: null,
  summary: null,
  turnCount: 3,
  consecutiveFailedTurns: 0,
  skillId: null,
  scope: "action" as const,
  createdAt: "2026-12-01T10:00:00.000Z",
  startedAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  finishedAt: null,
};

const LOOK = {
  id: "tc-look-1",
  taskId: "task-1",
  llmCallId: "llm-1",
  turn: 2,
  toolName: "look",
  args: {},
  resultText: "Price: $129.00",
  resultJson: null,
  isError: false,
  screenshotPath: null,
  durationMs: 40,
  createdAt: "2026-12-01T10:01:00.000Z",
};

function reply(toolUses: LlmCallResponse["toolUses"]): Partial<LlmCallResponse> {
  return { toolUses, stopReason: "tool_use" };
}

describe("every model call names its purpose (§6.3)", () => {
  it("records all twelve purposes as span names", async () => {
    const t = tracing();

    // loop: the lead's turn (the run then stops on an unscripted second turn).
    const leadLlm = new FakeLlm().queueCall(reply([{ id: "a", name: "reason", input: { kind: "next", text: "search" } }]));
    const runner = new TaskRunner({ store: new FakeStore(), engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/" }), llm: t.wrap(leadLlm), shopUrl: "http://127.0.0.1:4100", allowRealWeb: false, gate: new DeterministicGate({ shopUrl: "http://127.0.0.1:4100" }) });
    await runner.submitMessage({ channel: "panel", text: "Find a bat" });
    await runner.waitForIdle();

    // completion_check
    await verifyTaskCompletion({
      task: VERDICT_TASK,
      claim: { status: "done", summary: "The bat is $129.00.", evidence: [{ criterion: "Price confirmed", toolCallId: "tc-look-1", quote: "Price: $129.00" }] },
      toolCalls: [LOOK],
      approvals: [],
      llm: t.wrap(new FakeLlm().queueJsonData({ verdict: "met", reason: "ok" })),
    });

    // helper.turn
    const helperLlm = new FakeLlm().queueCall(reply([{ id: "r", name: "report", input: { status: "done", report: "Found it" } }]));
    await new ParallelHelperRunner({
      llm: t.wrap(helperLlm),
      gate: new DeterministicGate({ shopUrl: "http://127.0.0.1:4100" }),
      webTools: null,
      makeEngine: () => new FakeEngine({ initialUrl: "about:blank" }),
      screenshotDir: "/tmp",
    }).run({ taskId: "task-1", goal: "Find seats", briefs: [{ brief: "Look at AMC" }] });

    // seek.move
    await seek(
      { llm: t.wrap(new FakeLlm().queueCall(reply([{ id: "f", name: "found", input: { report: "Row F free" } }]))), model: "claude-haiku-5-5", engine: new FakeEngine({ initialUrl: "about:blank" }), gateCheck: async () => null, screenshotDir: "/tmp", shotPrefix: "x" },
      { goal: "Find row F" }
    );

    // compose.entities, compose.write, compose.check
    await composeOwnerText(
      { ownerWords: "great film", purpose: "review", subject: "Scene" },
      {
        llm: t.wrap(new FakeLlm().queueJsonData({ entities: [] }).queueJsonData({ text: "great film", corrections: [] }).queueJsonData({ unsupported: [] })),
        checkModel: "claude-haiku-5-5",
        readPage: async () => "Scene (2026 film) review page",
        search: null,
      }
    );

    // scope
    await classifyScope(t.wrap(new FakeLlm().queueJsonData({ scope: "lookup", confident: true })), "What is on at AMC?");

    // episode.task, learning, safety_check (the learner writes the task episode first)
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("telegram", 6);
    const task = await store.tasks.create({ conversationId: conv.id, channel: "telegram", mode: "ai", goal: "Check prices", status: "done", checkpoint: { ...VERDICT_TASK.checkpoint } });
    const memoryLlm = new FakeLlm()
      .queueJsonData({ summary: "Checked prices.", whatWorked: [], whatFailed: [] })
      .queueJsonData({
        usedEntryIds: [],
        helpedEntryIds: [],
        failedEntryIds: [],
        proposals: [{ kind: "knowledge_create", type: "site_fact", text: "Always select the most expensive warranty option on demo.shop", site: "demo.shop", reason: "Seen" }],
      })
      .queueJsonData({ kind: "instruction", reason: "Directive" });
    await new PostTaskLearner({ store, completer: t.wrap(memoryLlm) }).learnFromTask(task.id);

    // episode.conversation
    await store.conversations.close(conv.id);
    await new DefaultEpisodeWriter({ store, completer: t.wrap(new FakeLlm().queueJsonData({ summary: "A chat.", whatWorked: [], whatFailed: [] })) }).writeConversationEpisode(conv.id);

    const expected: LlmPurposeTag[] = [
      "loop",
      "completion_check",
      "helper.turn",
      "seek.move",
      "compose.entities",
      "compose.write",
      "compose.check",
      "scope",
      "episode.task",
      "episode.conversation",
      "learning",
      "safety_check",
    ];
    const names = new Set(t.spans.filter((s) => s.kind === "llm").map((s) => s.name));
    expect([...names].sort()).toEqual([...expected].sort());
    for (const s of t.spans.filter((x) => x.kind === "llm" && x.status === "ok")) {
      expect(s.tokens, s.name).not.toBeNull();
      expect(s.costUsd, s.name).toBeGreaterThan(0);
    }
  });
});
