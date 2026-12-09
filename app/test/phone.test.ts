import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { createTelegramSender, type TelegramApi } from "../src/channels/telegram";
import { createVapiSender } from "../src/channels/vapi";
import { OutboxWorker } from "../src/runner/outbox";
import {
  HANDOFF_CALLBACK_TEXT,
  PhoneCallCoordinator,
  speakableSummary,
  type VapiControlPayload,
} from "../src/runner/phoneCalls";
import { TaskRunner } from "../src/runner/taskRunner";
import { FAKE_USER_ID, FakeAuth, FakeEngine, FakeLlm, FakeStore } from "./fakes";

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

function createFakeTelegramApi(): TelegramApi & {
  sent: Array<{ chatId: string; text: string; buttons?: unknown[] }>;
} {
  const sent: Array<{ chatId: string; text: string; buttons?: unknown[] }> = [];
  return {
    sent,
    async getUpdates() {
      return [];
    },
    async sendMessage(chatId, text, buttons) {
      sent.push({ chatId, text, buttons });
      return { message_id: sent.length };
    },
    async answerCallbackQuery() {},
    async sendPhoto() {},
  };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function queueSimpleLookAndFinish(
  llm: FakeLlm,
  summary: string,
  quote: string
): void {
  llm.queueToolCall("note", {
    kind: "criteria",
    text: "Verified page state",
  });
  llm.queueToolCall("look", {});
  llm.queueCall((req) => {
    const lookId = findLastToolCallId(req, "look");
    return {
      contentBlocks: [],
      text: "Done.",
      toolUses: [
        {
          id: randomUUID(),
          name: "finish",
          input: {
            status: "done",
            summary,
            evidence: [
              {
                criterion: "Verified page state",
                toolCallId: lookId,
                quote,
              },
            ],
          },
        },
      ],
      stopReason: "tool_use",
      usage: {
        inputTokens: 80,
        outputTokens: 30,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      durationMs: 5,
      model: "claude-sonnet-4-5",
    };
  });
  llm.queueJsonData({ verdict: "met", reason: "Verified from look." });
}

describe("§11 phone call-back and live call coordination", () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  });

  it("answers short tasks directly on the live call via controlUrl before threshold", async () => {
    const store = new FakeStore();
    await store.settings.update({ phoneCallbackThresholdSeconds: 45 });

    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [],
          pageText: "Grade-A Bat — ₹18,500 — In Stock",
        },
      },
    });
    const llm = new FakeLlm();
    queueSimpleLookAndFinish(
      llm,
      "Grade-A Bat is in stock for ₹18,500.",
      "Grade-A Bat — ₹18,500 — In Stock"
    );

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    const controlCalls: Array<{ url: string; payload: VapiControlPayload }> = [];
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      postControl: async (url, payload) => {
        controlCalls.push({ url, payload });
      },
    });
    disposers.push(() => coordinator.dispose());

    const outboundCalls: Array<{ url: string; body: unknown }> = [];
    const outbox = new OutboxWorker({ store });
    outbox.registerSender(
      createVapiSender({
        getControlUrl: () => coordinator.getActiveControlUrl(),
        vapiApiKey: "vapi-key",
        vapiAssistantId: "asst-1",
        vapiPhoneNumberId: "num-1",
        phoneOf: async () => "+15550001111",
        fetchFn: (async (url, init) => {
          outboundCalls.push({
            url: String(url),
            body: init?.body ? JSON.parse(String(init.body)) : null,
          });
          return new Response(JSON.stringify({ id: "out-1" }), { status: 201 });
        }) as typeof fetch,
      })
    );

    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-short",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-short",
    });

    const submitted = await runner.submitMessage({
      channel: "phone",
      callId: "call-short",
      text: "Check Grade-A Bat price",
    });
    expect(submitted.action).toBe("started_task");
    const { taskId, conversationId } = submitted as {
      taskId: string;
      conversationId: string;
    };

    await coordinator.attachTaskToCall(taskId, "call-short", conversationId);
    await runner.waitForIdle();
    await coordinator.waitForPending();

    expect(controlCalls).toHaveLength(1);
    expect(controlCalls[0].url).toBe("https://control.vapi/call-short");
    expect(controlCalls[0].payload).toMatchObject({
      type: "add-message",
      triggerResponseEnabled: true,
      message: {
        role: "system",
        content: expect.stringContaining("Grade-A Bat is in stock for ₹18,500."),
      },
    });
    expect(
      controlCalls.some((c) => c.payload.type === "end-call")
    ).toBe(false);

    const outboxRows = await store.outbox.listByTask(taskId);
    expect(outboxRows.some((r) => r.kind === "callback")).toBe(false);
    expect(await outbox.dispatchOnce()).toBe(0);
    expect(outboundCalls).toHaveLength(0);
  });

  it("past the threshold promises a call-back without hanging up, and calls back if the caller left", async () => {
    const store = new FakeStore();
    await store.settings.update({ phoneCallbackThresholdSeconds: 0.05 });

    const shopUrl = "http://127.0.0.1:4100";
    const stepStarted = createDeferred<void>();
    const releaseStep = createDeferred<void>();

    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [{ ref: "e1", role: "button", name: "Search" }],
          pageText: "Grade-A Bat — ₹18,500",
        },
      },
      stepHandler: async (step) => {
        stepStarted.resolve();
        await releaseStep.promise;
        return { step, ok: true, status: "ok", ms: 60 };
      },
    });
    const llm = new FakeLlm();
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Search" }],
    });
    queueSimpleLookAndFinish(
      llm,
      "Order check finished: Grade-A Bat costs ₹18,500.",
      "Grade-A Bat — ₹18,500"
    );

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    const controlCalls: Array<{ url: string; payload: VapiControlPayload }> = [];
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      thresholdMs: 50,
      postControl: async (url, payload) => {
        controlCalls.push({ url, payload });
      },
    });
    disposers.push(() => coordinator.dispose());

    const outboundCalls: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    const outbox = new OutboxWorker({ store });
    outbox.registerSender(
      createVapiSender({
        getControlUrl: () => coordinator.getActiveControlUrl(),
        vapiApiKey: "vapi-key",
        vapiAssistantId: "asst-1",
        vapiPhoneNumberId: "num-1",
        phoneOf: async () => "+15550001111",
        fetchFn: (async (url, init) => {
          outboundCalls.push({
            url: String(url),
            body: JSON.parse(String(init?.body ?? "{}")),
          });
          return new Response(JSON.stringify({ id: "vapi-cb-1" }), {
            status: 201,
          });
        }) as typeof fetch,
      })
    );

    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-long",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-long",
    });

    const submitted = await runner.submitMessage({
      channel: "phone",
      callId: "call-long",
      text: "Check bat listing slowly",
    });
    const { taskId, conversationId } = submitted as {
      taskId: string;
      conversationId: string;
    };

    await coordinator.attachTaskToCall(taskId, "call-long", conversationId);
    await stepStarted.promise;

    // The 50ms threshold promises a call-back and asks for more questions; the call stays open.
    await waitForCondition(() => controlCalls.length >= 1);
    expect(controlCalls[0].url).toBe("https://control.vapi/call-long");
    expect(controlCalls[0].payload).toMatchObject({
      type: "add-message",
      triggerResponseEnabled: true,
      message: { role: "system", content: expect.stringContaining("any other questions") },
    });
    expect((controlCalls[0].payload as { message: { content: string } }).message.content).toContain("Do not end the call");
    expect(controlCalls.some((c) => c.payload.type === "end-call")).toBe(false);
    expect(coordinator.getActiveControlUrl()).toBe("https://control.vapi/call-long");

    // The caller hangs up before the answer is ready.
    await coordinator.handleCallEvent({ kind: "status-update", callId: "call-long", status: "ended" });
    expect(coordinator.getActiveControlUrl()).toBeUndefined();

    releaseStep.resolve();
    await runner.waitForIdle();
    await coordinator.waitForPending();

    // No extra control POSTs on the ended call.
    expect(controlCalls).toHaveLength(1);

    const outboxRows = await store.outbox.listByTask(taskId);
    const callbackRow = outboxRows.find((r) => r.kind === "callback");
    expect(callbackRow).toBeDefined();
    expect(callbackRow?.maxAttempts).toBe(2);
    // The full answer goes to Telegram once, so the call-back has no Telegram fallback.
    expect(callbackRow?.payload.fallbackChannel).toBeUndefined();
    expect(outboxRows.filter((r) => r.channel === "telegram" && r.kind === "text")).toHaveLength(1);

    const sentCount = await outbox.dispatchOnce();
    expect(sentCount).toBe(1);
    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0].url).toBe("https://api.vapi.ai/call/phone");
    expect(outboundCalls[0].body).toMatchObject({
      assistantId: "asst-1",
      phoneNumberId: "num-1",
      customer: { number: "+15550001111" },
      assistantOverrides: {
        firstMessage: "Order check finished: Grade-A Bat costs ₹18,500.",
      },
    });
  });

  it("past the threshold keeps the call open and speaks the answer live when the caller stayed on", async () => {
    const store = new FakeStore();
    await store.settings.update({ phoneCallbackThresholdSeconds: 0.05 });

    const shopUrl = "http://127.0.0.1:4100";
    const stepStarted = createDeferred<void>();
    const releaseStep = createDeferred<void>();

    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [{ ref: "e1", role: "button", name: "Search" }],
          pageText: "Grade-A Bat — ₹18,500",
        },
      },
      stepHandler: async (step) => {
        stepStarted.resolve();
        await releaseStep.promise;
        return { step, ok: true, status: "ok", ms: 60 };
      },
    });
    const llm = new FakeLlm();
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Search" }],
    });
    queueSimpleLookAndFinish(
      llm,
      "Order check finished: Grade-A Bat costs ₹18,500.",
      "Grade-A Bat — ₹18,500"
    );

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });

    const controlCalls: Array<{ url: string; payload: VapiControlPayload }> = [];
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      thresholdMs: 50,
      postControl: async (url, payload) => {
        controlCalls.push({ url, payload });
      },
    });
    disposers.push(() => coordinator.dispose());

    const outboundCalls: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    const outbox = new OutboxWorker({ store });
    outbox.registerSender(
      createVapiSender({
        getControlUrl: () => coordinator.getActiveControlUrl(),
        vapiApiKey: "vapi-key",
        vapiAssistantId: "asst-1",
        vapiPhoneNumberId: "num-1",
        phoneOf: async () => "+15550001111",
        fetchFn: (async (url, init) => {
          outboundCalls.push({
            url: String(url),
            body: JSON.parse(String(init?.body ?? "{}")),
          });
          return new Response(JSON.stringify({ id: "vapi-cb-1" }), {
            status: 201,
          });
        }) as typeof fetch,
      })
    );

    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-long",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-long",
    });

    const submitted = await runner.submitMessage({
      channel: "phone",
      callId: "call-long",
      text: "Check bat listing slowly",
    });
    const { taskId, conversationId } = submitted as {
      taskId: string;
      conversationId: string;
    };

    await coordinator.attachTaskToCall(taskId, "call-long", conversationId);
    await stepStarted.promise;

    // The threshold promises a call-back, but the caller stays on the line.
    await waitForCondition(() => controlCalls.length >= 1);
    expect(controlCalls.some((c) => c.payload.type === "end-call")).toBe(false);

    releaseStep.resolve();
    await runner.waitForIdle();
    await coordinator.waitForPending();

    // The answer is spoken on the open call, so no call-back is placed.
    expect(controlCalls).toHaveLength(2);
    expect(controlCalls[1].payload).toMatchObject({
      type: "add-message",
      message: { content: expect.stringContaining("Grade-A Bat costs ₹18,500") },
    });
    expect((await store.outbox.listByTask(taskId)).some((r) => r.kind === "callback")).toBe(false);
  });

  it("queues a second request on the call and answers both in the order asked", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const stepStarted = createDeferred<void>();
    const releaseStep = createDeferred<void>();
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [{ ref: "e1", role: "button", name: "Search" }],
          pageText: "Grade-A Bat — ₹18,500",
        },
      },
      stepHandler: async (step) => {
        stepStarted.resolve();
        await releaseStep.promise;
        return { step, ok: true, status: "ok", ms: 5 };
      },
    });
    const llm = new FakeLlm();
    llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Search" }] });
    queueSimpleLookAndFinish(llm, "Priya: the bat costs ₹18,500.", "Grade-A Bat — ₹18,500");
    queueSimpleLookAndFinish(llm, "Raj: the shop is open.", "Grade-A Bat — ₹18,500");

    const runner = new TaskRunner({ store, engine, llm, shopUrl, allowRealWeb: false });
    const controlCalls: Array<{ url: string; payload: VapiControlPayload }> = [];
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      thresholdMs: 60_000,
      postControl: async (url, payload) => {
        controlCalls.push({ url, payload });
      },
    });
    disposers.push(() => coordinator.dispose());
    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-two",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-two",
    });

    const first = (await runner.submitMessage({ channel: "phone", callId: "call-two", text: "[Asked by Priya on the call] bat price" })) as {
      action: string; taskId: string; conversationId: string;
    };
    expect(first.action).toBe("started_task");
    await coordinator.attachTaskToCall(first.taskId, "call-two", first.conversationId);
    await stepStarted.promise;

    const second = (await runner.submitMessage({
      channel: "phone",
      callId: "call-two",
      text: "[Asked by Raj on the call] is the shop open",
      newRequest: true,
    })) as { action: string; taskId: string; conversationId: string };
    expect(second.action).toBe("queued_task");
    expect(second.taskId).not.toBe(first.taskId);
    await coordinator.attachTaskToCall(second.taskId, "call-two", second.conversationId);
    // The voice already says it is queued: no "Busy with another task" message on the call.
    expect((await store.outbox.listByTask(second.taskId)).some((r) => r.kind === "text")).toBe(false);

    releaseStep.resolve();
    await waitForCondition(async () => (await store.tasks.get(second.taskId))?.status === "done", 5_000);
    await runner.waitForIdle();
    await coordinator.waitForPending();

    const spoken = controlCalls
      .map((c) => (c.payload.type === "add-message" ? c.payload.message.content : ""))
      .filter((t) => t.includes("Priya:") || t.includes("Raj:"));
    expect(spoken).toHaveLength(2);
    expect(spoken[0]).toContain("Priya: the bat costs");
    expect(spoken[1]).toContain("Raj: the shop is open");
  });

  it("does not take a new request from someone else as the answer to a pending question", async () => {
    const store = new FakeStore();
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: {} }),
      llm: new FakeLlm(),
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
    });
    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "phone",
      mode: "ai",
      goal: "book tickets",
      status: "waiting_user",
      checkpoint: { goal: "book tickets" } as never,
    });
    await store.tasks.updateStatus(task.id, "waiting_user", { pendingQuestion: "Which showtime?" } as never);
    const res = await runner.submitMessage({ channel: "phone", callId: "c", text: "what's the weather", newRequest: true });
    expect(res.action).toBe("queued_task");
    expect((await store.tasks.get(task.id))?.pendingQuestion).toBe("Which showtime?");
  });

  it("speaks results without the checker's labels and caveats", () => {
    expect(
      speakableSummary("Unconfirmed: **Ramayana** is at AMC Menlo Park 12. (Not confirmed: no final page view.)")
    ).toBe("Ramayana is at AMC Menlo Park 12.");
    expect(speakableSummary("Done: 56°F and clear.")).toBe("Done: 56°F and clear.");
  });

  it("keeps a 'Not confirmed' note in the middle and drops it only at the end", () => {
    const mid = "Seats: row F free (Not confirmed: prices) Showtimes are 7pm and 9pm (IMAX)";
    expect(speakableSummary(mid)).toBe(mid);
    expect(speakableSummary("Unconfirmed: 7pm (IMAX). (Not confirmed: no page view (cached).)")).toBe("7pm (IMAX).");
  });

  it("recognises 'stop' from a named person on a group call and tags their other requests", async () => {
    const store = new FakeStore();
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: {} }),
      llm: new FakeLlm(),
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
    });
    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "tickets", status: "running",
      checkpoint: { goal: "tickets" } as never,
    });
    const queued = await runner.submitMessage({ channel: "phone", callId: "c", text: "weather", askedBy: "Raj", newRequest: true });
    expect(queued.action).toBe("queued_task");
    const q = await store.tasks.get((queued as { taskId: string }).taskId);
    expect(q?.goal).toBe("[Asked by Raj on the call] weather");
    const stopped = await runner.submitMessage({ channel: "phone", callId: "c", text: "stop", askedBy: "Raj", newRequest: true });
    expect(stopped.action).toBe("cancelled");
  });

  it("asks a question by call-back with the question on Telegram, and nothing for Telegram when it is not set up", async () => {
    for (const configured of [true, false]) {
      const store = new FakeStore();
      const runner = new TaskRunner({
        store,
        engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: {} }),
        llm: new FakeLlm(),
        shopUrl: "http://127.0.0.1:4100",
        allowRealWeb: false,
      });
      const coordinator = new PhoneCallCoordinator({
        store, runner, thresholdMs: 60_000, postControl: async () => {}, telegramConfigured: () => configured,
      });
      disposers.push(() => coordinator.dispose());
      const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
      const task = await store.tasks.create({
        conversationId: conv.id, channel: "phone", mode: "ai", goal: "tickets", status: "running",
        checkpoint: { goal: "tickets" } as never,
      });
      await coordinator.attachTaskToCall(task.id, "call-q", conv.id);
      await coordinator.handleCallEvent({ kind: "status-update", callId: "call-q", status: "ended" });
      (runner as unknown as { emit(e: unknown): void }).emit({
        type: "question-asked", taskId: task.id, question: "Which showtime?", channel: "phone", at: Date.now(),
      });
      await coordinator.waitForPending();
      const rows = await store.outbox.listByTask(task.id);
      expect(rows.find((r) => r.kind === "callback")?.payload.fallbackChannel).toBeUndefined();
      const tg = rows.filter((r) => r.channel === "telegram");
      expect(tg.map((r) => r.payload.text)).toEqual(configured ? ["Which showtime?"] : []);
    }
  });

  it("starts a queued request's call-back timer when it starts running, not when it is queued", async () => {
    const store = new FakeStore();
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: {} }),
      llm: new FakeLlm(),
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
    });
    const controlCalls: VapiControlPayload[] = [];
    const coordinator = new PhoneCallCoordinator({
      store, runner, thresholdMs: 40, postControl: async (_u, p) => { controlCalls.push(p); },
    });
    disposers.push(() => coordinator.dispose());
    await coordinator.handleCallEvent({ kind: "status-update", callId: "call-q2", status: "in-progress", controlUrl: "https://c" });
    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    const task = await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "later", status: "queued",
      checkpoint: { goal: "later" } as never,
    });
    await coordinator.attachTaskToCall(task.id, "call-q2", conv.id);
    await new Promise((r) => setTimeout(r, 120));
    await coordinator.waitForPending();
    expect(controlCalls).toHaveLength(0);

    await store.tasks.updateStatus(task.id, "running");
    (runner as unknown as { emit(e: unknown): void }).emit({
      type: "task-started", taskId: task.id, conversationId: conv.id, goal: "later", channel: "phone", mode: "ai", at: Date.now(),
    });
    await waitForCondition(() => controlCalls.length === 1);
    expect(JSON.stringify(controlCalls[0])).toContain("any other questions");
  });

  it("calls the owner when a site needs a security check and nobody is on the line", async () => {
    const store = new FakeStore();
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "http://127.0.0.1:4100/", pages: {} }),
      llm: new FakeLlm(),
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
    });
    const coordinator = new PhoneCallCoordinator({ store, runner, thresholdMs: 60_000, postControl: async () => {} });
    disposers.push(() => coordinator.dispose());
    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    const task = await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "tickets", status: "running",
      checkpoint: { goal: "tickets" } as never,
    });
    await coordinator.attachTaskToCall(task.id, "call-gone", conv.id);
    await coordinator.handleCallEvent({ kind: "status-update", callId: "call-gone", status: "ended" });
    (runner as unknown as { emit(e: unknown): void }).emit({
      type: "handoff-requested", taskId: task.id, handoffId: "h1", reason: "Cloudflare check",
      url: "https://x", portalUrl: "https://p", channel: "phone", at: Date.now(),
    });
    await coordinator.waitForPending();
    const rows = await store.outbox.listByTask(task.id);
    const cb = rows.find((r) => r.kind === "callback");
    expect(cb?.payload.text).toBe(HANDOFF_CALLBACK_TEXT);
  });

  it("retries an unanswered call-back once (maxAttempts=2) and sends the answer to Telegram exactly once", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [],
          pageText: "Grade-A Bat — ₹18,500",
        },
      },
    });
    const llm = new FakeLlm();
    queueSimpleLookAndFinish(
      llm,
      "Your cricket bat order summary is ready.",
      "Grade-A Bat — ₹18,500"
    );

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      thresholdMs: 5_000,
    });
    disposers.push(() => coordinator.dispose());

    let outboundAttempts = 0;
    const tgApi = createFakeTelegramApi();
    const outbox = new OutboxWorker({
      store,
      baseBackoffMs: 100,
      maxBackoffMs: 100,
    });
    outbox.registerSender(
      createVapiSender({
        getControlUrl: () => coordinator.getActiveControlUrl(),
        vapiApiKey: "vapi-key",
        vapiAssistantId: "asst-1",
        vapiPhoneNumberId: "num-1",
        phoneOf: async () => "+15550001111",
        fetchFn: (async () => {
          outboundAttempts += 1;
          return new Response("no answer", { status: 503 });
        }) as typeof fetch,
      })
    );
    outbox.registerSender(
      createTelegramSender({ api: tgApi, chatOf: async () => "tg-owner" })
    );

    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-unanswered",
      status: "in-progress",
      controlUrl: "https://control.vapi/unanswered",
    });

    const submitted = await runner.submitMessage({
      channel: "phone",
      callId: "call-unanswered",
      text: "Check bat listing",
    });
    const { taskId, conversationId } = submitted as {
      taskId: string;
      conversationId: string;
    };
    await coordinator.attachTaskToCall(taskId, "call-unanswered", conversationId);

    // Drop the call so completion triggers an outbound callback.
    await coordinator.handleCallEvent({
      kind: "end-of-call-report",
      callId: "call-unanswered",
      endedReason: "customer-ended-call",
      transcript: "User: Check order",
    });

    await runner.waitForIdle();
    await coordinator.waitForPending();

    // Rows are due at the real clock's "now": dispatch from there, not a fixed date.
    const t0 = new Date(Date.now() + 1);
    // Attempt 1: the call-back fails and stays pending for 1 retry; the full answer reaches
    // Telegram at once (it is always sent in writing when the answer comes as a call-back).
    expect(await outbox.dispatchOnce(t0)).toBe(1);
    expect(outboundAttempts).toBe(1);
    expect(tgApi.sent).toEqual([
      { chatId: "tg-owner", text: "Your cricket bat order summary is ready.", buttons: undefined },
    ]);

    let rows = await store.outbox.listByTask(taskId);
    const cbAfterFirst = rows.find((r) => r.kind === "callback");
    expect(cbAfterFirst?.status).toBe("pending");
    expect(cbAfterFirst?.attempts).toBe(1);
    expect(cbAfterFirst?.maxAttempts).toBe(2);

    // Attempt 2 fails -> exhausted (maxAttempts=2), marked failed.
    const t1 = new Date(t0.getTime() + 500);
    expect(await outbox.dispatchOnce(t1)).toBe(0);
    expect(outboundAttempts).toBe(2);

    rows = await store.outbox.listByTask(taskId);
    const cbAfterSecond = rows.find((r) => r.kind === "callback");
    expect(cbAfterSecond?.status).toBe("failed");
    expect(cbAfterSecond?.attempts).toBe(2);

    // The owner already has the answer on Telegram: no second copy as a fallback.
    expect(await outbox.dispatchOnce(new Date(t1.getTime() + 60_000))).toBe(0);
    expect(tgApi.sent).toHaveLength(1);
  });

  it("does not cancel a running task when call drops mid-task, persists endedReason & transcript, and calls back", async () => {
    const store = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const stepStarted = createDeferred<void>();
    const releaseStep = createDeferred<void>();

    const engine = new FakeEngine({
      initialUrl: `${shopUrl}/`,
      pages: {
        "/": {
          title: "Cricket Shop",
          elements: [{ ref: "e1", role: "button", name: "Continue" }],
          pageText: "Confirmed order #9981",
        },
      },
      stepHandler: async (step) => {
        stepStarted.resolve();
        await releaseStep.promise;
        return { step, ok: true, status: "ok", ms: 20 };
      },
    });
    const llm = new FakeLlm();
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Continue" }],
    });
    queueSimpleLookAndFinish(
      llm,
      "Completed task after call drop: #9981.",
      "Confirmed order #9981"
    );

    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl,
      allowRealWeb: false,
    });
    const coordinator = new PhoneCallCoordinator({
      store,
      runner,
      thresholdMs: 5_000,
    });
    disposers.push(() => coordinator.dispose());

    const outboundCalls: Array<{ body: Record<string, unknown> }> = [];
    const outbox = new OutboxWorker({ store });
    outbox.registerSender(
      createVapiSender({
        getControlUrl: () => coordinator.getActiveControlUrl(),
        vapiApiKey: "vapi-key",
        vapiAssistantId: "asst-1",
        vapiPhoneNumberId: "num-1",
        phoneOf: async () => "+15550001111",
        fetchFn: (async (_url, init) => {
          outboundCalls.push({
            body: JSON.parse(String(init?.body ?? "{}")),
          });
          return new Response(JSON.stringify({ id: "vapi-drop-cb" }), {
            status: 201,
          });
        }) as typeof fetch,
      })
    );

    await coordinator.handleCallEvent({
      kind: "status-update",
      callId: "call-drop",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-drop",
    });

    const submitted = await runner.submitMessage({
      channel: "phone",
      callId: "call-drop",
      text: "Check confirmation #9981",
    });
    const { taskId, conversationId } = submitted as {
      taskId: string;
      conversationId: string;
    };
    await coordinator.attachTaskToCall(taskId, "call-drop", conversationId);

    await stepStarted.promise;

    await coordinator.handleCallEvent({
      kind: "end-of-call-report",
      callId: "call-drop",
      endedReason: "customer-ended-call",
      transcript: "Caller: Check confirmation #9981\nAssistant: On it.",
      endedAt: "2026-12-02T10:01:00.000Z",
    });

    // Running task must remain running after call drop.
    const runningTask = await store.tasks.get(taskId);
    expect(runningTask?.status).toBe("running");

    const callRow = await store.calls.getByVapiCallId("call-drop");
    expect(callRow?.endedReason).toBe("customer-ended-call");
    expect(callRow?.transcript).toBe(
      "Caller: Check confirmation #9981\nAssistant: On it."
    );
    expect(callRow?.endedAt).toBe("2026-12-02T10:01:00.000Z");

    releaseStep.resolve();
    await runner.waitForIdle();
    await coordinator.waitForPending();

    const finishedTask = await store.tasks.get(taskId);
    expect(finishedTask?.status).toBe("done");

    expect(await outbox.dispatchOnce()).toBe(1);
    expect(outboundCalls).toHaveLength(1);
    expect(outboundCalls[0].body).toMatchObject({
      assistantOverrides: {
        firstMessage: "Completed task after call drop: #9981.",
      },
    });
  });

  it("cancels phone approval/handoff cleanly without Telegram, and speaks notice on live call with Telegram", async () => {
    const shopUrl = "http://127.0.0.1:4100";

    // Part 1: Telegram unconfigured -> cancels cleanly and explains on live call.
    {
      const store = new FakeStore();
      const engine = new FakeEngine({
        initialUrl: `${shopUrl}/checkout`,
        pages: {
          "/checkout": {
            title: "Checkout",
            elements: [{ ref: "e1", role: "button", name: "Place order" }],
            pageText: "Total: ₹18,500",
          },
        },
      });
      const llm = new FakeLlm();
      llm.queueToolCall("act", {
        steps: [{ action: "click", role: "button", name: "Place order" }],
      });

      const runner = new TaskRunner({
        store,
        engine,
        llm,
        shopUrl,
        allowRealWeb: false,
        telegramConfigured: () => false,
      });

      const controlCalls: Array<{ url: string; payload: VapiControlPayload }> =
        [];
      const coordinator = new PhoneCallCoordinator({
        store,
        runner,
        thresholdMs: 5_000,
        postControl: async (url, payload) => {
          controlCalls.push({ url, payload });
        },
      });
      disposers.push(() => coordinator.dispose());

      await coordinator.handleCallEvent({
        kind: "status-update",
        callId: "call-no-tg",
        status: "in-progress",
        controlUrl: "https://control.vapi/no-tg",
      });

      const submitted = await runner.submitMessage({
        channel: "phone",
        callId: "call-no-tg",
        text: "Place the order",
      });
      const { taskId, conversationId } = submitted as {
        taskId: string;
        conversationId: string;
      };
      await coordinator.attachTaskToCall(taskId, "call-no-tg", conversationId);

      await runner.waitForIdle();
      await coordinator.waitForPending();

      const task = await store.tasks.get(taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.summary).toMatch(/Telegram/i);

      expect(controlCalls).toHaveLength(1);
      expect(controlCalls[0].payload).toMatchObject({
        type: "add-message",
        message: {
          role: "system",
          content: expect.stringMatching(/Telegram/i),
        },
      });
    }

    // Part 2: Telegram configured -> speaks notice on live call and sends link to Telegram.
    {
      const store = new FakeStore();
      const auth = new FakeAuth({ store });
      const engine = new FakeEngine({
        initialUrl: `${shopUrl}/checkout`,
        pages: {
          "/checkout": {
            title: "Checkout",
            elements: [{ ref: "e1", role: "button", name: "Place order" }],
            pageText: "Total: ₹18,500",
          },
        },
      });
      const llm = new FakeLlm();
      llm.queueToolCall("act", {
        steps: [{ action: "click", role: "button", name: "Place order" }],
      });

      const runner = new TaskRunner({
        store,
        engine,
        llm,
        shopUrl,
        allowRealWeb: false,
        auth,
        telegramConfigured: () => true,
        getApprovalBaseUrl: () => "https://tunnel.example",
      });

      const controlCalls: Array<{ url: string; payload: VapiControlPayload }> =
        [];
      const coordinator = new PhoneCallCoordinator({
        store,
        runner,
        thresholdMs: 5_000,
        postControl: async (url, payload) => {
          controlCalls.push({ url, payload });
        },
      });
      disposers.push(() => coordinator.dispose());

      const tgApi = createFakeTelegramApi();
      const outbox = new OutboxWorker({ store });
      outbox.registerSender(
        createTelegramSender({ api: tgApi, chatOf: async () => "tg-owner" })
      );

      await coordinator.handleCallEvent({
        kind: "status-update",
        callId: "call-with-tg",
        status: "in-progress",
        controlUrl: "https://control.vapi/with-tg",
      });

      const submitted = await runner.submitMessage({
        channel: "phone",
        callId: "call-with-tg",
        text: "Place the order",
      });
      const { taskId, conversationId } = submitted as {
        taskId: string;
        conversationId: string;
      };
      await coordinator.attachTaskToCall(taskId, "call-with-tg", conversationId);

      await waitForCondition(async () => {
        const t = await store.tasks.get(taskId);
        return t?.status === "waiting_approval";
      });
      await coordinator.waitForPending();

      // Coordinator spoke on the live call that the approval link went to Telegram.
      expect(controlCalls.length).toBeGreaterThanOrEqual(1);
      expect(controlCalls[0].url).toBe("https://control.vapi/with-tg");
      expect(controlCalls[0].payload).toMatchObject({
        type: "add-message",
        triggerResponseEnabled: true,
        message: {
          role: "system",
          content: expect.stringMatching(/Telegram/i),
        },
      });

      // Outbox delivers the approval link to Telegram cleanly without duplicating on phone.
      expect(await outbox.dispatchOnce()).toBe(1);
      expect(tgApi.sent).toHaveLength(1);
      expect(tgApi.sent[0].buttons).toEqual([
        {
          text: "Open Approval Page",
          url: expect.stringContaining("https://tunnel.example/approve/"),
        },
      ]);

      await runner.cancelActive();
      await runner.waitForIdle();
      await coordinator.waitForPending();
    }
  });

  it("delivers ask_user questions on the live call or via callback when dropped, and announces handoff links", async () => {
    const shopUrl = "http://127.0.0.1:4100";

    // Live call question + handoff notice
    {
      const store = new FakeStore();
      const engine = new FakeEngine({
        initialUrl: `${shopUrl}/`,
        pages: { "/": { title: "Shop", elements: [] } },
      });
      const llm = new FakeLlm();
      llm.queueToolCall("ask_user", { question: "Short handle or long handle?" });
      llm.queueToolCall("hand_off", { reason: "CAPTCHA check required" });

      const runner = new TaskRunner({
        store,
        engine,
        llm,
        shopUrl,
        allowRealWeb: false,
        telegramConfigured: () => true,
        getPortalBaseUrl: () => "https://tunnel.example",
      });

      const controlCalls: Array<{ url: string; payload: VapiControlPayload }> =
        [];
      const coordinator = new PhoneCallCoordinator({
        store,
        runner,
        thresholdMs: 5_000,
        postControl: async (url, payload) => {
          controlCalls.push({ url, payload });
        },
      });
      disposers.push(() => coordinator.dispose());

      const tgApi = createFakeTelegramApi();
      const outbox = new OutboxWorker({ store });
      outbox.registerSender(
        createTelegramSender({ api: tgApi, chatOf: async () => "tg-owner" })
      );

      await coordinator.handleCallEvent({
        kind: "status-update",
        callId: "call-q",
        status: "in-progress",
        controlUrl: "https://control.vapi/call-q",
      });

      const submitted = await runner.submitMessage({
        channel: "phone",
        callId: "call-q",
        text: "Find a cricket bat",
      });
      const { taskId, conversationId } = submitted as {
        taskId: string;
        conversationId: string;
      };
      await coordinator.attachTaskToCall(taskId, "call-q", conversationId);

      await waitForCondition(async () => {
        const t = await store.tasks.get(taskId);
        return t?.status === "waiting_user";
      });
      await coordinator.waitForPending();

      expect(controlCalls[0].payload).toMatchObject({
        type: "add-message",
        triggerResponseEnabled: true,
        message: {
          role: "system",
          content: expect.stringContaining("Short handle or long handle?"),
        },
      });

      await runner.answerQuestion(taskId, "Short handle");
      await waitForCondition(async () => {
        const t = await store.tasks.get(taskId);
        return t?.status === "waiting_handoff";
      });
      await coordinator.waitForPending();

      expect(controlCalls[1].payload).toMatchObject({
        type: "add-message",
        triggerResponseEnabled: true,
        message: {
          role: "system",
          content: expect.stringMatching(/Telegram/i),
        },
      });

      expect(await outbox.dispatchOnce()).toBe(1);
      expect(tgApi.sent).toHaveLength(1);
      expect(tgApi.sent[0].text).toContain("CAPTCHA check required");

      await runner.cancelActive();
      await runner.waitForIdle();
      await coordinator.waitForPending();
    }

    // Dropped call question -> callback outbox row
    {
      const store = new FakeStore();
      const engine = new FakeEngine({
        initialUrl: `${shopUrl}/`,
        pages: { "/": { title: "Shop", elements: [] } },
      });
      const llm = new FakeLlm();
      llm.queueToolCall("ask_user", { question: "Which delivery address?" });

      const runner = new TaskRunner({
        store,
        engine,
        llm,
        shopUrl,
        allowRealWeb: false,
      });
      const coordinator = new PhoneCallCoordinator({
        store,
        runner,
        thresholdMs: 5_000,
      });
      disposers.push(() => coordinator.dispose());

      const outboundCalls: Array<{ body: Record<string, unknown> }> = [];
      const outbox = new OutboxWorker({ store });
      outbox.registerSender(
        createVapiSender({
          getControlUrl: () => coordinator.getActiveControlUrl(),
          vapiApiKey: "vapi-key",
          vapiAssistantId: "asst-1",
          vapiPhoneNumberId: "num-1",
          phoneOf: async () => "+15550001111",
          fetchFn: (async (_url, init) => {
            outboundCalls.push({
              body: JSON.parse(String(init?.body ?? "{}")),
            });
            return new Response(JSON.stringify({ id: "vapi-q-cb" }), {
              status: 201,
            });
          }) as typeof fetch,
        })
      );

      await coordinator.handleCallEvent({
        kind: "status-update",
        callId: "call-q-drop",
        status: "in-progress",
        controlUrl: "https://control.vapi/call-q-drop",
      });
      await coordinator.handleCallEvent({
        kind: "end-of-call-report",
        callId: "call-q-drop",
        endedReason: "customer-ended-call",
        transcript: "Caller: Ship a bat",
      });

      const submitted = await runner.submitMessage({
        channel: "phone",
        callId: "call-q-drop",
        text: "Ship a bat",
      });
      const { taskId, conversationId } = submitted as {
        taskId: string;
        conversationId: string;
      };
      await coordinator.attachTaskToCall(taskId, "call-q-drop", conversationId);

      await waitForCondition(async () => {
        const t = await store.tasks.get(taskId);
        const rows = await store.outbox.listByTask(taskId);
        return t?.status === "waiting_user" && rows.some((r) => r.kind === "callback");
      });
      await coordinator.waitForPending();

      expect(await outbox.dispatchOnce()).toBe(1);
      expect(outboundCalls).toHaveLength(1);
      expect(outboundCalls[0].body).toMatchObject({
        assistantOverrides: {
          firstMessage: "Which delivery address?",
        },
      });

      await runner.cancelActive();
      await runner.waitForIdle();
      await coordinator.waitForPending();
    }
  });
});
