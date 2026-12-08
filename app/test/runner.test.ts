import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import type { TaskEvent } from "../src/model/types";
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

describe("TaskRunner tool loop, waiting states, and controls", () => {
  it("executes note, navigate, look, recall, act, and finish end-to-end", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Demo Shop Home",
          elements: [{ ref: "e1", role: "link", name: "Cricket Bats" }],
          pageText: "Welcome to Demo Shop",
        },
        "/bats": {
          title: "Cricket Bats",
          elements: [{ ref: "e2", role: "button", name: "Add Grade-A Bat" }],
          pageText: "Grade-A Bat — $129.00 — In Stock",
        },
      },
      transitions: {
        "/|link|Cricket Bats": "/bats",
      },
    });
    const llm = new FakeLlm();

    await store.episodes.create({
      kind: "task",
      conversationId: randomUUID(),
      channel: "telegram",
      goal: "Buy cricket equipment",
      sites: ["127.0.0.1"],
      status: "done",
      whatWorked: ["Grade-A Bat is stocked under Cricket Bats"],
      summary: "Found Grade-A Bat at $129.00",
    });

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });
    const events: TaskEvent[] = [];
    runner.onEvent((ev) => events.push(ev));

    llm.queueToolCall("note", {
      kind: "criteria",
      text: "Confirm Grade-A Bat price",
    });
    llm.queueToolCall("note", {
      kind: "next",
      text: "Recall past bat notes and open shop",
    });
    llm.queueToolCall("recall", { query: "cricket" });
    llm.queueToolCall("navigate", { url: `${shopUrl}/` });
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "link", name: "Cricket Bats" }],
    });
    llm.queueToolCall("look", {});
    llm.queueToolCall("note", {
      kind: "checked",
      text: "Grade-A Bat",
      result: "$129.00 In Stock",
    });
    llm.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "Submitting finish.",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Grade-A Bat costs $129.00 and is In Stock.",
              evidence: [
                {
                  criterion: "Confirm Grade-A Bat price",
                  toolCallId: lookId,
                  quote: "$129.00",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        durationMs: 4,
        model: "claude-sonnet-4-5",
      };
    });
    llm.queueJsonData({ verdict: "met", reason: "Price confirmed in look." });

    const submitRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "msg-1",
      text: "Find Grade-A Bat price",
    });
    expect(submitRes.action).toBe("started_task");

    await runner.waitForIdle();

    const taskId = (submitRes as { taskId: string }).taskId;
    const task = await store.tasks.get(taskId);
    expect(task?.status).toBe("done");
    expect(task?.summary).toBe("Grade-A Bat costs $129.00 and is In Stock.");
    expect(task?.checkpoint.criteria).toEqual(["Confirm Grade-A Bat price"]);
    expect(task?.checkpoint.checked).toHaveLength(1);
    expect(task?.checkpoint.checked[0].item).toBe("Grade-A Bat");
    expect(task?.checkpoint.next).toBe("Recall past bat notes and open shop");

    const toolCalls = await store.toolCalls.listByTask(taskId);
    expect(toolCalls.some((t) => t.toolName === "recall" && t.resultText.includes("Grade-A Bat"))).toBe(true);
    expect(toolCalls.some((t) => t.toolName === "navigate" && !t.isError)).toBe(true);
    expect(toolCalls.some((t) => t.toolName === "look" && t.resultText.includes("$129.00"))).toBe(true);

    const outbox = await store.outbox.listByTask(taskId);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].payload.text).toBe("Grade-A Bat costs $129.00 and is In Stock.");
    expect(events.some((e) => e.type === "note-added")).toBe(true);
    expect(events.some((e) => e.type === "task-finished" && e.status === "done")).toBe(true);
  });

  it("stops act batch on first failure and on a missing target after a page change, and enforces origin check", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/page1`,
      pages: {
        "/page1": { title: "Page 1", elements: [] },
        "/page2": { title: "Page 2", elements: [] },
      },
      transitions: {
        "/page1|button|Go Page 2": "/page2",
      },
      stepHandler: (step) => {
        if (step.action === "click" && step.name === "Broken") {
          return { step, ok: false, error: "Element missing", ms: 2, status: "failed" };
        }
      },
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    // Disallowed external navigate
    llm.queueToolCall("navigate", { url: "https://evil.example/steal" });
    // A URL change no longer stops the batch; the second step's target is not on page 2, so it does not run
    llm.queueToolCall("act", {
      steps: [
        { action: "click", role: "button", name: "Go Page 2" },
        { action: "click", role: "button", name: "Should Not Run" },
      ],
    });
    // Batch that stops on failure (second step must NOT run)
    llm.queueToolCall("act", {
      steps: [
        { action: "click", role: "button", name: "Broken" },
        { action: "click", role: "button", name: "After Failure" },
      ],
    });
    llm.queueToolCall("note", { kind: "criteria", text: "Test batch stop" });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Verified act stops.",
            evidence: [
              {
                criterion: "Test batch stop",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Page 2",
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
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const res = await runner.submitMessage({ channel: "terminal", text: "Test act stopping" });
    await runner.waitForIdle();

    const taskId = (res as { taskId: string }).taskId;
    const tcs = await store.toolCalls.listByTask(taskId);
    const navErr = tcs.find((t) => t.toolName === "navigate");
    expect(navErr?.isError).toBe(true);
    expect(navErr?.resultText).toMatch(/blocked/i);

    const ranNames = engine.ran.map((s) => ("name" in s ? s.name : s.action));
    expect(ranNames).toEqual(["Go Page 2", "Broken"]);
    const acts = tcs.filter((t) => t.toolName === "act");
    expect((acts[0].resultJson as { stoppedReason: string }).stoppedReason).toBe('not found: button "Should Not Run"');
    expect((acts[1].resultJson as { stoppedReason: string }).stoppedReason).toBe("Element missing");
  });

  it("pauses on ask_user and resumes when owner answers", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Blue Jersey $40" } },
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    llm.queueToolCall("note", { kind: "criteria", text: "Confirm chosen color" });
    llm.queueToolCall("ask_user", { question: "Blue or Red?" });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Selected Blue Jersey.",
            evidence: [
              {
                criterion: "Confirm chosen color",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Blue Jersey",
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
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const started = await runner.submitMessage({
      channel: "telegram",
      externalId: "u1",
      text: "Pick a jersey",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner.status()).status === "waiting_user");
    const st = await runner.status();
    expect(st.pendingQuestion).toBe("Blue or Red?");

    const answerRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "u2",
      text: "Blue",
    });
    expect(answerRes.action).toBe("answered_question");

    await runner.waitForIdle();
    const task = await store.tasks.get(taskId);
    expect(task?.status).toBe("done");
    expect(task?.pendingQuestion).toBeNull();

    const tcs = await store.toolCalls.listByTask(taskId);
    const askTc = tcs.find((t) => t.toolName === "ask_user");
    expect(askTc?.resultText).toContain("Blue");
  });

  it("auto-detects verification gate, pauses without snapshots, and takes fresh look after resume", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    let captchaCleared = false;
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/gate`,
      pages: {
        "/gate": {
          title: "Verify",
          elements: [],
          pageText: "Please solve CAPTCHA",
        },
        "/ok": {
          title: "Unlocked",
          elements: [],
          pageText: "Account Confirmed #777",
        },
      },
    });
    const snapshotSpy = vi.spyOn(engine, "snapshot");

    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
      getPortalBaseUrl: () => "https://portal.example",
      detectVerificationGate: (snap) =>
        snap.pageText?.includes("CAPTCHA") && !captchaCleared
          ? "CAPTCHA challenge detected"
          : null,
    });

    llm.queueToolCall("note", { kind: "criteria", text: "Confirm account code" });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Account Confirmed #777",
            evidence: [
              {
                criterion: "Confirm account code",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Account Confirmed #777",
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
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const res = await runner.submitMessage({
      channel: "telegram",
      text: "Check my account status",
    });
    const taskId = (res as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner.status()).status === "waiting_handoff");
    const countWhileWaiting = snapshotSpy.mock.calls.length;
    expect(countWhileWaiting).toBe(1);

    // Wait briefly to ensure no background snapshot polling occurs during handoff.
    await new Promise((r) => setTimeout(r, 80));
    expect(snapshotSpy.mock.calls.length).toBe(countWhileWaiting);

    const st = await runner.status();
    expect(st.pendingHandoffId).toBeTruthy();

    // Simulate owner completing CAPTCHA in portal
    captchaCleared = true;
    await engine.open(`${shopUrl}/ok`);
    const resolved = await runner.resolveHandoff(st.pendingHandoffId!, "resumed");
    expect(resolved).toBe(true);

    await runner.waitForIdle();
    // Exactly one fresh look taken after resume
    expect(snapshotSpy.mock.calls.length).toBe(2);
    const task = await store.tasks.get(taskId);
    expect(task?.status).toBe("done");
  });

  it("replays skills with gate checks via run_skill and falls back to LLM on step failure", async () => {
    const store = new FakeStore();
    const auth = new FakeAuth({ store, initialPasscode: "1357", initialTotpCode: "246810" });
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": { title: "Shop", elements: [], pageText: "Cart ready" },
        "/done": { title: "Receipt", elements: [], pageText: "Paid $25" },
      },
      transitions: {
        "/|button|Pay now": "/done",
      },
      stepHandler: (step) => {
        if (step.action === "click" && step.name === "Missing Button") {
          return { step, ok: false, error: "Not found", ms: 1, status: "failed" };
        }
      },
    });

    const skill = await store.skills.create({
      name: "Quick Buy",
      goalPattern: "buy {{item}}",
      site: "127.0.0.1",
      parameters: [{ name: "item", description: "Item", required: true }],
      steps: [
        {
          pathPattern: "/",
          step: { action: "fill", role: "textbox", name: "Search", value: "{{item}}" },
        },
        {
          pathPattern: "/",
          step: { action: "click", role: "button", name: "Missing Button" },
        },
        {
          pathPattern: "/",
          step: { action: "click", role: "button", name: "Pay now" },
        },
      ],
    });

    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      auth,
      shopUrl,
      allowRealWeb: false,
    });

    llm.queueToolCall("note", { kind: "criteria", text: "Order paid" });
    llm.queueToolCall("run_skill", { skillId: skill.id, params: { item: "Ball" } });
    // After run_skill stops on "Missing Button", model continues by hand and clicks gated "Pay now"
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Pay now" }],
    });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Paid $25 for Ball",
            evidence: [
              {
                criterion: "Order paid",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Paid $25",
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "claude-sonnet-4-5",
    }));
    llm.queueJsonData({ verdict: "met", reason: "Paid confirmed." });

    const started = await runner.submitMessage({ channel: "telegram", text: "Buy Ball" });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => (await runner.status()).status === "waiting_approval");
    const st = await runner.status();
    expect(st.pendingApprovalId).toBeTruthy();

    // One-tap approve must fail for "full" approval
    const oneTap = await runner.resolveOneTapApproval(st.pendingApprovalId!, "approve");
    expect(oneTap).toBe(false);

    const decision = await runner.submitApprovalDecision({
      approvalId: st.pendingApprovalId!,
      decision: "approve",
      passcode: "1357",
      secondFactorCode: "246810",
    });
    expect(decision.ok).toBe(true);

    await runner.waitForIdle();
    const task = await store.tasks.get(taskId);
    expect(task?.status).toBe("done");
    const tcs = await store.toolCalls.listByTask(taskId);
    const skillTc = tcs.find((t) => t.toolName === "run_skill");
    expect(skillTc?.isError).toBe(true);
    expect(skillTc?.resultText).toContain("Missing Button");
  });

  it("injects in-flight steering messages, ignores duplicate externalId, and rejects passcodes", async () => {
    const store = new FakeStore();
    const auth = new FakeAuth({ store, initialPasscode: "4321" });
    const shopUrl = "http://127.0.0.1:4100";

    let releaseAct!: () => void;
    const actBlocked = new Promise<void>((resolve) => {
      releaseAct = resolve;
    });

    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Green Hat $19" } },
      stepHandler: async (step) => {
        if (step.action === "wait") {
          await actBlocked;
        }
        return { step, ok: true, ms: 1, status: "ok" };
      },
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      auth,
      shopUrl,
      allowRealWeb: false,
    });

    // Reject secret passcode immediately without storing in messages
    const secretRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "sec-1",
      text: "4321",
    });
    expect(secretRes.action).toBe("rejected_secret");
    expect(llm.callRequests).toHaveLength(0);

    llm.queueToolCall("note", { kind: "criteria", text: "Confirm hat price" });
    llm.queueToolCall("act", { steps: [{ action: "wait", ms: 10 }] });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Green Hat $19",
            evidence: [
              {
                criterion: "Confirm hat price",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Green Hat $19",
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
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const startRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "dup-1",
      text: "Find hat price",
    });
    expect(startRes.action).toBe("started_task");

    // Duplicate externalId ignored
    const dupRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "dup-1",
      text: "Find hat price",
    });
    expect(dupRes.action).toBe("replied");
    expect((await runner.status()).queuedCount).toBe(0);

    // Wait until act(wait) is running, then steer
    await waitForCondition(() => engine.ran.some((s) => s.action === "wait"));
    const steerRes = await runner.submitMessage({
      channel: "telegram",
      externalId: "steer-1",
      text: "Prefer the green one",
    });
    expect(steerRes.action).toBe("injected_to_active");

    releaseAct();
    await runner.waitForIdle();

    const sawSteering = llm.callRequests.some((req) =>
      req.messages.some((m) =>
        m.content.some(
          (b) => b.type === "text" && b.text.includes("Prefer the green one")
        )
      )
    );
    expect(sawSteering).toBe(true);

    // Ensure passcode was never stored in messages
    const allMsgs = await store.messages.listByConversation(
      (startRes as { conversationId: string }).conversationId
    );
    expect(allMsgs.some((m) => m.content.includes("4321"))).toBe(false);
  });

  it("queues second task and runs it automatically after first finishes, and supports stop cancellation", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [], pageText: "Item OK" } },
      stepHandler: async (step) => {
        if (step.action === "wait") {
          await firstGate;
        }
        return { step, ok: true, ms: 1, status: "ok" };
      },
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    // Task 1: wait -> stop cancels it
    llm.queueToolCall("act", { steps: [{ action: "wait", ms: 5 }] });
    // Task 2 (queued): note -> look -> finish
    llm.queueToolCall("note", { kind: "criteria", text: "Check Item OK" });
    llm.queueToolCall("look", {});
    llm.queueCall((req) => ({
      contentBlocks: [],
      text: "",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary: "Item OK verified.",
            evidence: [
              {
                criterion: "Check Item OK",
                toolCallId: findLastToolCallId(req, "look"),
                quote: "Item OK",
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
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const r1 = await runner.submitMessage({ channel: "terminal", text: "Task 1" });
    expect(r1.action).toBe("started_task");
    const r2 = await runner.startTask("Task 2", "terminal");
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error("Expected queued task");
    expect(r2.status).toBe("queued");
    expect((await runner.status()).queuedCount).toBe(1);

    await waitForCondition(() => engine.ran.some((s) => s.action === "wait"));
    const stopRes = await runner.submitMessage({ channel: "terminal", text: "stop" });
    expect(stopRes.action).toBe("cancelled");
    releaseFirst();

    await runner.waitForIdle();

    const t1 = await store.tasks.get((r1 as { taskId: string }).taskId);
    const t2 = await store.tasks.get((r2 as { taskId: string }).taskId);
    expect(t1?.status).toBe("cancelled");
    expect(t2?.status).toBe("done");
  });

  it("logs a failed post-task learner instead of dropping the error", async () => {
    const store = new FakeStore();
    const logs: string[] = [];
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: { "/": { title: "Shop", elements: [] } } }),
      llm: new FakeLlm(),
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
      learner: {
        learnFromTask: async () => {
          throw new Error("400 invalid_request_error: output_config.format.schema");
        },
        validateProposal: async () => ({ safe: true }),
      },
      log: (line) => logs.push(line),
    });

    const run = await runner.submitMessage({ channel: "terminal", text: "Check the bat price" });
    await runner.waitForIdle();

    const taskId = (run as { taskId: string }).taskId;
    expect(logs).toContain(`[learning] task ${taskId}: nothing learned: 400 invalid_request_error: output_config.format.schema`);
  });

  it("enforces consecutive failed turns limit, maxTurns limit, and phone+no-telegram guard", async () => {
    const store = new FakeStore();
    await store.settings.update({
      maxConsecutiveFailedTurns: 2,
      maxTurns: 5,
    });
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: { "/": { title: "Shop", elements: [] } },
      stepHandler: (step) => ({
        step,
        ok: false,
        error: "Boom",
        ms: 1,
        status: "failed",
      }),
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
      telegramConfigured: () => false,
    });

    // 1. Consecutive failed turns limit (2)
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "X" }] });
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "X" }] });
    const failRun = await runner.submitMessage({ channel: "terminal", text: "Fail twice" });
    await runner.waitForIdle();
    const failedTask = await store.tasks.get((failRun as { taskId: string }).taskId);
    expect(failedTask?.status).toBe("failed");
    expect(failedTask?.summary).toMatch(/consecutive failed turns/i);

    // 2. Max turns limit (2)
    await store.settings.update({
      maxConsecutiveFailedTurns: 10,
      maxTurns: 2,
    });
    llm.queueToolCall("look", {});
    llm.queueToolCall("look", {});
    const turnRun = await runner.submitMessage({ channel: "terminal", text: "Hit max turns" });
    await runner.waitForIdle();
    const turnTask = await store.tasks.get((turnRun as { taskId: string }).taskId);
    expect(turnTask?.status).toBe("failed");
    expect(turnTask?.summary).toMatch(/maximum turn limit/i);

    // 3. Phone channel cancels when reaching approval/handoff without Telegram
    await store.settings.update({ maxTurns: 10 });
    llm.queueToolCall("hand_off", { reason: "Login needed" });
    const phoneRun = await runner.submitMessage({ channel: "phone", text: "Login and buy" });
    await runner.waitForIdle();
    const phoneTask = await store.tasks.get((phoneRun as { taskId: string }).taskId);
    expect(phoneTask?.status).toBe("cancelled");
    expect(phoneTask?.summary).toMatch(/Telegram/i);
  });
});
