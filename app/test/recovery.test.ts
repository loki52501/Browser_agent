import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { OutboxWorker, type OutboxSender } from "../src/runner/outbox";
import type { Gate } from "../src/runner/Runner";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeAuth, FakeEngine, FakeLlm, FakeStore } from "./fakes";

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

function findLastToolCallId(req: LlmCallRequest, toolName: string): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i];
    if (msg.role !== "assistant") continue;
    for (let j = msg.content.length - 1; j >= 0; j -= 1) {
      const block = msg.content[j];
      if (block.type === "tool_use" && block.name === toolName) {
        return block.id;
      }
    }
  }
  throw new Error(`No tool_use found for "${toolName}" in LLM request`);
}

describe("TaskRunner crash recovery (resumePending)", () => {
  it("(a) converts mid-step crash inflightStep to outcome_unknown without re-running it, takes fresh look, and completes", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";

    // Simulate process crash during engine.act([step]) by cloning store mid-step.
    let crashedSnapshot: FakeStore | null = null;
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/cart`,
      pages: {
        "/cart": { title: "Tickets", elements: [], pageText: "Ticket #101 ready" },
        "/opened": { title: "Opened", elements: [], pageText: "Ticket #101 active" },
      },
      stepHandler: async (step) => {
        if (step.action === "click" && step.name === "Open Ticket") {
          // Simulate crash right after inflightStep was persisted, while step is executing.
          crashedSnapshot = store1.clone();
          throw new Error("Simulated process crash");
        }
        return { step, ok: true, ms: 1, status: "ok" };
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Confirm ticket #101" });
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Open Ticket" }],
    });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Check ticket #101",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(() => crashedSnapshot !== null);

    // Verify the cloned store captured the crash state while status === "running" and inflightStep !== null.
    const crashedStore = crashedSnapshot!;
    const crashedTask = await crashedStore.tasks.get(taskId);
    expect(crashedTask?.status).toBe("running");
    expect(crashedTask?.checkpoint.inflightStep).not.toBeNull();
    expect(crashedTask?.checkpoint.inflightStep?.step).toEqual({
      action: "click",
      role: "button",
      name: "Open Ticket",
    });

    // Simulate restart on the cloned store with a fresh engine & runner.
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/opened`,
      pages: {
        "/opened": { title: "Opened", elements: [], pageText: "Ticket #101 active" },
      },
    });
    const llm2 = new FakeLlm();
    llm2.queueCall((req) => {
      // Confirm the LLM sees the outcome_unknown warning AND the fresh recovery look.
      const serialized = JSON.stringify(req.messages);
      expect(serialized).toContain("outcome unknown");
      expect(serialized).toContain("Ticket #101 active");
      // The runner's recovery look is recorded under the primitive name.
      const lookId = findLastToolCallId(req, "observe");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Ticket #101 active.",
              evidence: [
                {
                  criterion: "Confirm ticket #101",
                  toolCallId: lookId,
                  quote: "Ticket #101 active",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 2,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueJsonData({ verdict: "met", reason: "Fresh look confirmed Ticket #101." });

    const runner2 = new TaskRunner({
      store: crashedStore,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
    });

    await runner2.resumePending();
    await runner2.waitForIdle();

    // The interrupted step must NOT have been re-executed on engine2!
    expect(engine2.ran).toEqual([]);

    const recoveredTask = await crashedStore.tasks.get(taskId);
    expect(recoveredTask?.status).toBe("done");
    expect(recoveredTask?.checkpoint.inflightStep).toBeNull();

    const tcs = await crashedStore.toolCalls.listByTask(taskId);
    const unknownRow = tcs.find((t) => t.resultJson?.status === "outcome_unknown");
    expect(unknownRow).toBeDefined();
    expect(unknownRow?.isError).toBe(true);
    expect(unknownRow?.resultText).toMatch(/outcome unknown/i);
  });

  it("(b) resumes waiting_approval across restart so full approval still executes once and completes", async () => {
    const store1 = new FakeStore();
    const auth1 = new FakeAuth({
      store: store1,
      initialPasscode: "2468",
      initialTotpCode: "112233",
    });
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": { title: "Checkout", elements: [], pageText: "Total $99" },
      },
    });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Place order" });
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      auth: auth1,
      shopUrl,
      allowRealWeb: false,
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Buy item and place order",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner1.status()).status === "waiting_approval");
    const statusBeforeCrash = await runner1.status();
    const approvalId = statusBeforeCrash.pendingApprovalId!;
    expect(approvalId).toBeTruthy();

    // Simulate process restart while waiting_approval
    const store2 = store1.clone();
    const auth2 = new FakeAuth({
      store: store2,
      initialPasscode: "2468",
      initialTotpCode: "112233",
    });
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": { title: "Checkout", elements: [], pageText: "Total $99" },
        "/receipt": { title: "Receipt", elements: [], pageText: "Confirmed #888" },
      },
      transitions: {
        "/checkout|button|Place order": "/receipt",
      },
    });
    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Order Confirmed #888",
            evidence: [
              {
                criterion: "Place order",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Confirmed #888",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 60, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 2,
      model: "claude-sonnet-4-5",
    }));
    llm2.queueJsonData({ verdict: "met", reason: "Order confirmed after approval." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      auth: auth2,
      shopUrl,
      allowRealWeb: false,
    });

    await runner2.resumePending();
    const statusAfterRestart = await runner2.status();
    expect(statusAfterRestart.status).toBe("waiting_approval");
    expect(statusAfterRestart.pendingApprovalId).toBe(approvalId);

    // Approve via runner2.submitApprovalDecision (passcode + TOTP)
    const dec = await runner2.submitApprovalDecision({
      approvalId,
      decision: "approve",
      passcode: "2468",
      secondFactorCode: "112233",
    });
    expect(dec.ok).toBe(true);

    await runner2.waitForIdle();

    expect(engine2.ran).toEqual([
      { action: "click", role: "button", name: "Place order" },
    ]);
    const approvalAfter = await store2.approvals.get(approvalId);
    expect(approvalAfter?.status).toBe("used");

    const taskAfter = await store2.tasks.get(taskId);
    expect(taskAfter?.status).toBe("done");
  });

  it("(b2) resumes waiting_approval across restart for one_tap approvals", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const oneTapGate: Gate = {
      classifyStep(step) {
        if (step.action === "click" && step.name === "Send Message") {
          return { needsApproval: true, level: "one_tap", reason: "Send action" };
        }
        return { needsApproval: false, level: null, reason: "ok" };
      },
      checkOrigin: () => ({ allowed: true, origin: shopUrl }),
      buildApprovalSummary: (step) =>
        `Send via ${"name" in step ? step.name : step.action}`,
    };

    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/msg`,
      pages: { "/msg": { title: "Msg", elements: [], pageText: "Draft" } },
    });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Message sent" });
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Send Message" }],
    });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      gate: oneTapGate,
      shopUrl,
      allowRealWeb: false,
    });
    const started = await runner1.submitMessage({ channel: "telegram", text: "Send note" });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner1.status()).status === "waiting_approval");
    const approvalId = (await runner1.status()).pendingApprovalId!;

    const store2 = store1.clone();
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/msg`,
      pages: {
        "/msg": { title: "Msg", elements: [], pageText: "Draft" },
        "/sent": { title: "Sent", elements: [], pageText: "Message Sent!" },
      },
      transitions: { "/msg|button|Send Message": "/sent" },
    });
    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Message Sent!",
            evidence: [
              {
                criterion: "Message sent",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Message Sent!",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "claude-sonnet-4-5",
    }));
    llm2.queueJsonData({ verdict: "met", reason: "Sent." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      gate: oneTapGate,
      shopUrl,
      allowRealWeb: false,
    });
    await runner2.resumePending();

    expect(await runner2.resolveOneTapApproval(approvalId, "approve")).toBe(true);
    await runner2.waitForIdle();

    const task = await store2.tasks.get(taskId);
    expect(task?.status).toBe("done");
  });

  it("(c) resumes waiting_handoff across restart without snapshots while waiting and takes fresh look on resume", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/login`,
      pages: { "/login": { title: "Login", elements: [], pageText: "Sign in" } },
    });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Logged in account page" });
    llm1.queueToolCall("hand_off", { reason: "Owner login needed" });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
    });

    const started = await runner1.submitMessage({ channel: "telegram", text: "Check account" });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner1.status()).status === "waiting_handoff");
    const handoffId = (await runner1.status()).pendingHandoffId!;

    const store2 = store1.clone();
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/account`,
      pages: {
        "/account": { title: "Account", elements: [], pageText: "Welcome back, Owner" },
      },
    });
    const snapshotSpy = vi.spyOn(engine2, "snapshot");
    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Logged in: Welcome back, Owner",
            evidence: [
              {
                criterion: "Logged in account page",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Welcome back, Owner",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "claude-sonnet-4-5",
    }));
    llm2.queueJsonData({ verdict: "met", reason: "Account page verified." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
    });
    await runner2.resumePending();

    expect((await runner2.status()).status).toBe("waiting_handoff");
    await new Promise((r) => setTimeout(r, 70));
    expect(snapshotSpy).not.toHaveBeenCalled();

    expect(await runner2.resolveHandoff(handoffId, "resumed")).toBe(true);
    await runner2.waitForIdle();

    expect(snapshotSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    const task = await store2.tasks.get(taskId);
    expect(task?.status).toBe("done");
  });

  it("(d) resumes waiting_user across restart so answerQuestion wakes the task and finishes", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Size Large $30" } },
    });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Confirm selected size price" });
    llm1.queueToolCall("ask_user", { question: "Which size?" });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
    });

    const started = await runner1.submitMessage({ channel: "terminal", text: "Check shirt price" });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner1.status()).status === "waiting_user");

    const store2 = store1.clone();
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Size Large $30" } },
    });
    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Size Large costs $30",
            evidence: [
              {
                criterion: "Confirm selected size price",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Size Large $30",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "claude-sonnet-4-5",
    }));
    llm2.queueJsonData({ verdict: "met", reason: "ok" });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
    });
    await runner2.resumePending();

    const status = await runner2.status();
    expect(status.status).toBe("waiting_user");
    expect(status.pendingQuestion).toBe("Which size?");

    expect(await runner2.answerQuestion(taskId, "Large")).toBe(true);
    await runner2.waitForIdle();

    const task = await store2.tasks.get(taskId);
    expect(task?.status).toBe("done");
    expect(task?.pendingQuestion).toBeNull();
  });

  it("(e) preserves unsent outbox result across crash before delivery and delivers once after restart", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Widget $15" } },
    });
    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Widget price" });
    llm1.queueToolCall("look", {});
    llm1.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Widget costs $15.",
            evidence: [
              {
                criterion: "Widget price",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Widget $15",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "claude-sonnet-4-5",
    }));
    llm1.queueJsonData({ verdict: "met", reason: "ok" });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
    });

    const started = await runner1.submitMessage({ channel: "telegram", text: "Widget price?" });
    const taskId = (started as { taskId: string }).taskId;
    await runner1.waitForIdle();

    // No OutboxWorker ran before crash, so outbox still holds the pending message.
    const store2 = store1.clone();
    const pendingBefore = await store2.outbox.listByTask(taskId);
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0].status).toBe("pending");

    const runner2 = new TaskRunner({
      store: store2,
      engine: new FakeEngine({ initialUrl: shopUrl }),
      llm: new FakeLlm(),
      shopUrl,
      allowRealWeb: false,
    });
    await runner2.resumePending();
    await runner2.waitForIdle();

    // Task was already done, so runner2 did not re-run it; OutboxWorker delivers the unsent row once.
    const delivered: string[] = [];
    const sender: OutboxSender = {
      channel: "telegram",
      isConfigured: () => true,
      async sendText(text) {
        delivered.push(text);
      },
    };
    const worker = new OutboxWorker({ store: store2 });
    worker.registerSender(sender);

    const firstCount = await worker.dispatchOnce();
    const secondCount = await worker.dispatchOnce();
    expect(firstCount).toBe(1);
    expect(secondCount).toBe(0);
    expect(delivered).toEqual(["Widget costs $15."]);
  });
});
