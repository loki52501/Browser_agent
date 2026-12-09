import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallResponse } from "../src/adapters/llm/Llm";
import { handleTelegramUpdate, type TelegramApi } from "../src/channels/telegram";
import { handleVapiWebhook } from "../src/channels/vapi";
import type { PageFacts, TaskEvent, TargetFacts } from "../src/model/types";
import { channelTap } from "../src/monitor/taps/events";
import { DeterministicGate } from "../src/runner/gate";
import { OutboxWorker } from "../src/runner/outbox";
import { PhoneCallCoordinator } from "../src/runner/phoneCalls";
import type { Runner } from "../src/runner/Runner";
import { TaskRunner } from "../src/runner/taskRunner";
import { anyCaller, FakeAuth, FakeEngine, FakeLlm, FakeStore, singleChat } from "./fakes";
import { memoryTracer } from "./monitorHarness";

const shopUrl = "http://127.0.0.1:4100";
const plainPage: PageFacts = { moneyInPlay: false, moneySignals: [] };
const buyNow: TargetFacts = { kind: "post_submit", formMethod: "post", region: "main", matchedName: true, href: null, containerText: "Buy Now" };

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}

function tools(...uses: Array<[string, Record<string, unknown>]>): Partial<LlmCallResponse> {
  return { toolUses: uses.map(([name, input]) => ({ id: randomUUID(), name, input })), stopReason: "tool_use" };
}

function setup(opts: { auth?: FakeAuth; store?: FakeStore; scopeModel?: string } = {}) {
  const m = memoryTracer();
  const store = opts.store ?? new FakeStore();
  const llm = new FakeLlm();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/`,
    pages: { "/": { title: "Shop", elements: [{ ref: "e1", role: "button", name: "Buy Now" }], pageText: "Ball $25" } },
    targetFacts: { "Buy Now": buyNow },
    pageFacts: plainPage,
  });
  const runner = new TaskRunner({
    store,
    engine: m.engine(engine),
    llm: m.llm(llm),
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    auth: opts.auth,
    telemetry: m.tracer,
    ...(opts.scopeModel ? { scopeModel: opts.scopeModel } : {}),
  });
  const channelIns = () => m.spans.filter((s) => s.kind === "channel.in");
  return { m, store, llm, runner, channelIns };
}

/** A model call that waits until released: holds a task in "running". */
function heldTurn() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const response = async (): Promise<LlmCallResponse> => {
    await gate;
    throw new Error("released");
  };
  return { response, release };
}

describe("the channel layer: channel.in per routing result", () => {
  it("records started, queued, injected, cancelled and replied in the right traces, and never the text", async () => {
    const { m, runner, llm, channelIns } = setup();
    const held = heldTurn();
    llm.queueCall(held.response);

    const started = await runner.submitMessage({ channel: "telegram", externalId: "m1", text: "Find a ball" });
    const queued = await runner.submitMessage({ channel: "phone", text: "Then book a court", newRequest: true, callId: "call-7" });
    const injected = await runner.submitMessage({ channel: "telegram", externalId: "m3", text: "under $30 please" });
    const duplicate = await runner.submitMessage({ channel: "telegram", externalId: "m3", text: "under $30 please" });
    const cancelled = await runner.submitMessage({ channel: "telegram", text: "stop" });
    held.release();
    await runner.waitForIdle();

    expect([started.action, queued.action, injected.action, duplicate.action, cancelled.action]).toEqual([
      "started_task",
      "queued_task",
      "injected_to_active",
      "replied",
      "cancelled",
    ]);
    const firstTask = (started as { taskId: string }).taskId;
    const queuedTask = (queued as { taskId: string }).taskId;
    const byRouting = (routing: string) => channelIns().filter((s) => s.attrs.routing === routing);

    expect(byRouting("started_task")[0]).toMatchObject({ traceId: firstTask, name: "telegram", parentSpanId: null, agent: "system" });
    expect(byRouting("queued_task")[0]).toMatchObject({ traceId: queuedTask, name: "phone", attrs: expect.objectContaining({ callId: "call-7", newRequest: true }) });
    expect(byRouting("injected_to_active")[0].traceId).toBe(firstTask);
    expect(byRouting("cancelled")[0].traceId).toBe(firstTask);
    // A message that started nothing is its own one-span trace.
    const replied = byRouting("replied")[0];
    expect(m.spans.filter((s) => s.traceId === replied.traceId)).toHaveLength(1);
    expect(channelIns().every((s) => s.attrs.textLength !== undefined)).toBe(true);
    expect(JSON.stringify(m.spans)).not.toContain("under $30");
  });

  it("records an answered question, the question's wait, and a replayed skill", async () => {
    const { m, store, runner, llm, channelIns } = setup();
    llm.queueCall(tools(["ask_user", { question: "Blue or red?" }]));
    const started = await runner.submitMessage({ channel: "telegram", text: "Pick a jersey" });
    const taskId = (started as { taskId: string }).taskId;
    await until(async () => (await runner.status()).status === "waiting_user");
    const answered = await runner.submitMessage({ channel: "telegram", text: "Blue" });
    await runner.waitForIdle();

    expect(answered.action).toBe("answered_question");
    expect(channelIns().find((s) => s.attrs.routing === "answered_question")?.traceId).toBe(taskId);
    const wait = m.spans.find((s) => s.kind === "wait")!;
    expect(wait).toMatchObject({ name: "question", layer: "owner", traceId: taskId, status: "ok", attrs: expect.objectContaining({ outcome: "answered" }) });
    expect(JSON.stringify(wait)).not.toContain("Blue");

    await store.skills.create({ name: "Buy ball", goalPattern: "buy ball", site: "127.0.0.1", parameters: [], steps: [] });
    const replay = await runner.submitMessage({ channel: "panel", text: "again" });
    await runner.waitForIdle();
    expect(replay.action).toBe("replayed_skill");
    expect(channelIns().find((s) => s.attrs.routing === "replayed_skill")?.traceId).toBe((replay as { taskId: string }).taskId);
  });

  it("records a rejected passcode as its routing result and length only", async () => {
    const auth = new FakeAuth({ store: new FakeStore(), initialPasscode: "8642" });
    const { m, runner, channelIns } = setup({ auth });
    const res = await runner.submitMessage({ channel: "telegram", text: "8642" });

    expect(res.action).toBe("rejected_secret");
    expect(channelIns()[0].attrs).toMatchObject({ routing: "rejected_secret", textLength: 4 });
    expect(JSON.stringify(m.spans)).not.toContain("8642");
    expect(JSON.stringify([...m.payloads.values()])).not.toContain("8642");
  });

  it("puts the scope classifier's call in the task's trace", async () => {
    const { m, runner, llm } = setup({ scopeModel: "claude-haiku-5-5" });
    llm.queueJsonData({ scope: "lookup", confident: true });
    const started = await runner.submitMessage({ channel: "panel", text: "What is on at AMC?" });
    await runner.waitForIdle();
    const scope = m.spans.find((s) => s.kind === "llm" && s.name === "scope")!;
    expect(scope.traceId).toBe((started as { taskId: string }).taskId);
  });
});

describe("the owner's waits", () => {
  it("records an approval wait from request to decision", async () => {
    const { m, runner, llm } = setup();
    llm.queueCall(tools(["act", { steps: [{ action: "click", role: "button", name: "Buy Now" }] }]));
    const started = await runner.submitMessage({ channel: "telegram", text: "Buy the ball" });
    const taskId = (started as { taskId: string }).taskId;
    await until(async () => (await runner.status()).status === "waiting_approval");
    const approvalId = (await runner.status()).pendingApprovalId!;
    await runner.resolveOneTapApproval(approvalId, "deny");
    await runner.waitForIdle();

    const wait = m.spans.find((s) => s.kind === "wait")!;
    expect(wait).toMatchObject({ name: "approval", traceId: taskId, status: "blocked", ref: { table: "approvals", id: approvalId }, attrs: expect.objectContaining({ outcome: "denied" }) });
    const decision = m.spans.find((s) => s.kind === "channel.in" && s.attrs.routing === "approval_deny")!;
    expect(decision.traceId).toBe(taskId);
  });

  it("records a hand-off wait with its outcome only", async () => {
    const { m, runner, llm } = setup();
    llm.queueCall(tools(["hand_off", { reason: "Login needed with my password hunter2" }]));
    const started = await runner.submitMessage({ channel: "telegram", text: "Check my account" });
    const taskId = (started as { taskId: string }).taskId;
    await until(async () => (await runner.status()).status === "waiting_handoff");
    const handoffId = (await runner.status()).pendingHandoffId!;
    await runner.resolveHandoff(handoffId, "cancelled");
    await runner.waitForIdle();

    const wait = m.spans.find((s) => s.kind === "wait")!;
    expect(wait).toMatchObject({ name: "handoff", traceId: taskId, status: "cancelled", ref: { table: "handoffs", id: handoffId }, attrs: { outcome: "cancelled" } });
  });
});

describe("deliveries", () => {
  it("records a retried delivery as two channel.out spans in the task's trace", async () => {
    const m = memoryTracer();
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("telegram", 6);
    const task = await store.tasks.create({ conversationId: conv.id, channel: "telegram", mode: "ai", goal: "x", status: "done", checkpoint: { goal: "x", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 } });
    const row = await store.outbox.enqueue({ taskId: task.id, conversationId: conv.id, channel: "telegram", kind: "text", payload: { text: "Done: AMC 4:45p", status: "done" }, nextAttemptAt: new Date(0) });
    let calls = 0;
    const worker = new OutboxWorker({ store, baseBackoffMs: 1, telemetry: m.tracer });
    worker.registerSender({
      channel: "telegram",
      isConfigured: () => true,
      sendText: async () => {
        calls += 1;
        if (calls === 1) throw new Error("telegram 502");
      },
    });
    await worker.dispatchOnce(new Date(1_000));
    await worker.dispatchOnce(new Date(2_000));

    const outs = m.spans.filter((s) => s.kind === "channel.out");
    expect(outs).toHaveLength(2);
    expect(outs.map((s) => [s.traceId, s.status, s.attrs.attempt])).toEqual([
      [task.id, "error", 1],
      [task.id, "ok", 2],
    ]);
    expect(outs[0]).toMatchObject({ name: "telegram", error: "telegram 502", ref: { table: "outbox", id: row.id }, attrs: expect.objectContaining({ final: true, kind: "text" }) });
    expect(JSON.stringify(outs)).not.toContain("AMC 4:45p");
  });

  it("records what the phone coordinator speaks on a live call, and the call itself", async () => {
    const m = memoryTracer();
    const store = new FakeStore();
    let listener: ((e: TaskEvent) => void) | null = null;
    const runner = { onEvent: (cb: (e: TaskEvent) => void) => ((listener = cb), () => undefined) } as unknown as Runner;
    const spoken: string[] = [];
    const phone = new PhoneCallCoordinator({
      store,
      runner,
      postControl: async (_url, payload) => {
        spoken.push(payload.type);
      },
      telemetry: m.tracer,
    });
    const conv = await store.conversations.getOrCreateActive("phone", 6);
    const task = await store.tasks.create({ conversationId: conv.id, channel: "phone", mode: "ai", goal: "x", status: "running", checkpoint: { goal: "x", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 } });
    await phone.handleCallEvent({ kind: "status-update", callId: "c1", status: "in-progress", controlUrl: "https://vapi.example/control/c1" });
    await phone.attachTaskToCall(task.id, "c1", conv.id);
    listener!({ type: "task-finished", taskId: task.id, status: "done", summary: "AMC 4:45p", turns: 2, ms: 1000, mode: "ai", channel: "phone", at: Date.now() });
    await phone.waitForPending();
    await phone.handleCallEvent({ kind: "end-of-call-report", callId: "c1", endedReason: "customer-ended-call", transcript: "secret words" });
    await phone.waitForPending();
    phone.dispose();

    expect(spoken).toEqual(["add-message"]);
    const out = m.spans.find((s) => s.kind === "channel.out")!;
    expect(out).toMatchObject({ name: "phone", traceId: task.id, attrs: expect.objectContaining({ live: true, kind: "answer", final: true }) });
    const call = m.spans.find((s) => s.kind === "call")!;
    expect(call).toMatchObject({ traceId: task.id, attrs: expect.objectContaining({ callId: "c1", answered: "live", endedReason: "customer-ended-call" }) });
    expect(JSON.stringify(m.spans)).not.toContain("secret words");
  });
});

describe("channel edges", () => {
  function telegramApi(): TelegramApi & { sent: string[] } {
    const sent: string[] = [];
    return {
      sent,
      getUpdates: async () => [],
      sendMessage: async (_chat, text) => {
        sent.push(text);
        return { message_id: 1 };
      },
      answerCallbackQuery: async () => undefined,
      sendPhoto: async () => undefined,
    };
  }

  it("times a Telegram update around the runner, in the task's trace, and marks a stranger", async () => {
    const { m, runner, llm } = setup();
    llm.queueCall(new Error("stop here"));
    const tap = channelTap(m.tracer);
    const api = telegramApi();
    await handleTelegramUpdate({ message: { chat: { id: 42 }, message_id: 7, text: "Find a ball" } }, { api, chats: singleChat("42", runner), tap });
    await handleTelegramUpdate({ message: { chat: { id: 99 }, message_id: 8, text: "/start" } }, { api, chats: singleChat("42", runner), tap });
    await runner.waitForIdle();

    const edges = m.spans.filter((s) => s.kind === "channel.edge");
    const owner = edges.find((s) => s.attrs.linked === true)!;
    const stranger = edges.find((s) => s.attrs.linked === false)!;
    const channelIn = m.spans.find((s) => s.kind === "channel.in")!;
    expect(channelIn.parentSpanId).toBe(owner.spanId);
    expect(owner.traceId).toBe(channelIn.traceId);
    expect(m.spans.some((s) => s.kind === "task" && s.traceId === owner.traceId)).toBe(true);
    expect(stranger).toMatchObject({ name: "telegram message" });
    expect(JSON.stringify(edges)).not.toContain("Find a ball");
  });

  it("times a phone webhook and each voice-assistant tool, and records an unauthorized one by type only", async () => {
    const { m, runner, llm } = setup();
    llm.queueCall(new Error("stop here"));
    const tap = channelTap(m.tracer);
    const deps = { secret: "s3cret", callerOf: anyCaller({ runner }), tap };
    const denied = await handleVapiWebhook({ message: { type: "tool-calls", toolCallList: [] } }, "wrong", deps);
    const ok = await handleVapiWebhook(
      { message: { type: "tool-calls", call: { id: "call-1" }, toolCallList: [{ id: "t1", function: { name: "start_task", arguments: { goal: "Find a ball" } } }] } },
      "s3cret",
      deps
    );
    await runner.waitForIdle();

    expect([denied.status, ok.status]).toEqual([401, 200]);
    const edges = m.spans.filter((s) => s.kind === "channel.edge");
    expect(edges.find((s) => s.attrs.outcome === "unauthorized")).toMatchObject({ name: "phone tool-calls" });
    const tool = edges.find((s) => s.name === "phone tool start_task")!;
    const webhook = edges.find((s) => s.spanId === tool.parentSpanId)!;
    expect(webhook).toMatchObject({ name: "phone tool-calls", attrs: expect.objectContaining({ callId: "call-1" }) });
    const channelIn = m.spans.find((s) => s.kind === "channel.in")!;
    expect(channelIn.parentSpanId).toBe(tool.spanId);
    expect(new Set([webhook.traceId, tool.traceId, channelIn.traceId]).size).toBe(1);
    expect(JSON.stringify(edges)).not.toContain("s3cret");
  });
});
