import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramSender,
  handleTelegramUpdate,
  STRANGER_CHAT_REPLY,
  type TelegramApi,
  type TelegramButton,
} from "../src/channels/telegram";
import {
  createTerminalSender,
  handleTerminalLine,
  interpretTerminalLine,
} from "../src/channels/terminal";
import {
  VAPI_FIRST_MESSAGE,
  VAPI_SYSTEM_PROMPT,
  VAPI_TOOLS,
  VAPI_TURN_TAKING,
  createVapiRouter,
  createVapiSender,
  handleVapiWebhook,
  type VapiCallEvent,
} from "../src/channels/vapi";
import {
  buildPanelDashboard,
  createPanelRouter,
  summariseEvents,
} from "../src/channels/panel/server";
import type { ApprovalLevel, PageSignature, TaskEvent } from "../src/model/types";
import { anyCaller, FAKE_USER_ID, singleChat } from "./fakes";
import type { LiveBrowserFrame, Runner, RunnerStatus } from "../src/runner/Runner";

function createFakeRunner(overrides?: Partial<Runner>): {
  runner: Runner;
  emit: (event: TaskEvent) => void;
  mocks: {
    submitMessage: ReturnType<typeof vi.fn>;
    startTask: ReturnType<typeof vi.fn>;
    replayLastSkill: ReturnType<typeof vi.fn>;
    cancelActive: ReturnType<typeof vi.fn>;
    answerQuestion: ReturnType<typeof vi.fn>;
    resolveOneTapApproval: ReturnType<typeof vi.fn>;
    resolveHandoff: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    resumePending: ReturnType<typeof vi.fn>;
    setCallControlUrl: ReturnType<typeof vi.fn>;
  };
} {
  const listeners = new Set<(event: TaskEvent) => void>();
  const defaultStatus: RunnerStatus = {
    activeTaskId: null,
    status: "idle",
    goal: null,
    channel: null,
    queuedCount: 0,
    pendingApprovalId: null,
    pendingHandoffId: null,
    pendingQuestion: null,
  };

  const mocks = {
    submitMessage: vi.fn().mockResolvedValue({
      action: "started_task",
      taskId: "task-1",
      conversationId: "conv-1",
    }),
    startTask: vi.fn().mockResolvedValue({
      ok: true,
      taskId: "task-1",
      status: "running",
    }),
    replayLastSkill: vi.fn().mockResolvedValue({ ok: true, taskId: "task-2" }),
    cancelActive: vi.fn().mockResolvedValue(true),
    answerQuestion: vi.fn().mockResolvedValue(true),
    resolveOneTapApproval: vi.fn().mockResolvedValue(true),
    resolveHandoff: vi.fn().mockResolvedValue(true),
    status: vi.fn().mockResolvedValue(defaultStatus),
    resumePending: vi.fn().mockResolvedValue(undefined),
    setCallControlUrl: vi.fn().mockResolvedValue(undefined),
  };

  const runner: Runner = {
    submitMessage: mocks.submitMessage,
    startTask: mocks.startTask,
    replayLastSkill: mocks.replayLastSkill,
    cancelActive: mocks.cancelActive,
    answerQuestion: mocks.answerQuestion,
    resolveOneTapApproval: mocks.resolveOneTapApproval,
    resolveHandoff: mocks.resolveHandoff,
    status: mocks.status,
    resumePending: mocks.resumePending,
    onEvent(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    setCallControlUrl: mocks.setCallControlUrl,
    ...overrides,
  };

  return {
    runner,
    emit(event: TaskEvent) {
      for (const cb of listeners) {
        cb(event);
      }
    },
    mocks,
  };
}

class FakeTelegramApi implements TelegramApi {
  sent: { chatId: string; text: string; buttons?: TelegramButton[] }[] = [];
  photos: { chatId: string; filePath: string; caption: string }[] = [];
  answered: string[] = [];

  async getUpdates(): Promise<unknown[]> {
    return [];
  }

  async sendMessage(
    chatId: string,
    text: string,
    buttons?: TelegramButton[]
  ): Promise<{ message_id: number }> {
    this.sent.push(buttons ? { chatId, text, buttons } : { chatId, text });
    return { message_id: this.sent.length };
  }

  async answerCallbackQuery(id: string): Promise<void> {
    this.answered.push(id);
  }

  async sendPhoto(
    chatId: string,
    filePath: string,
    caption: string
  ): Promise<void> {
    this.photos.push({ chatId, filePath, caption });
  }
}

describe("telegram channel", () => {
  let api: FakeTelegramApi;
  let tempDirs: string[];

  beforeEach(() => {
    api = new FakeTelegramApi();
    tempDirs = [];
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes owner messages with externalId=String(message_id) to runner.submitMessage", async () => {
    const { runner, mocks } = createFakeRunner();

    await handleTelegramUpdate(
      {
        update_id: 10,
        message: {
          message_id: 4242,
          chat: { id: 111 },
          text: "  buy the cricket bat  ",
        },
      },
      { api, chats: singleChat("111", runner) }
    );

    expect(mocks.submitMessage).toHaveBeenCalledWith({
      channel: "telegram",
      externalId: "4242",
      text: "buy the cricket bat",
    });
    expect(api.sent.at(-1)).toEqual({ chatId: "111", text: "On it." });
  });

  it("handles /start, strangers, stop, again, in-flight, and rejected_secret replies", async () => {
    const { runner, mocks } = createFakeRunner();

    // A stranger reaches no runner; it gets the short reply only when the chats say so (once).
    let replies = 1;
    const chats = { ...singleChat("111", runner), stranger: async () => replies-- > 0 };
    await handleTelegramUpdate(
      { message: { message_id: 1, chat: { id: "999" }, text: "buy bat" } },
      { api, chats }
    );
    await handleTelegramUpdate(
      { message: { message_id: 2, chat: { id: "999" }, text: "/start" } },
      { api, chats }
    );
    expect(mocks.submitMessage).not.toHaveBeenCalled();
    expect(api.sent).toEqual([{ chatId: "999", text: STRANGER_CHAT_REPLY }]);

    await handleTelegramUpdate(
      { message: { message_id: 3, chat: { id: "111" }, text: "/start" } },
      { api, chats: singleChat("111", runner) }
    );
    expect(api.sent.at(-1)?.text).toContain("Ready.");

    mocks.submitMessage.mockResolvedValueOnce({
      action: "cancelled",
      taskId: "t1",
      conversationId: "c1",
    });
    await handleTelegramUpdate(
      { message: { message_id: 4, chat: { id: "111" }, text: "/stop" } },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.submitMessage).toHaveBeenLastCalledWith({
      channel: "telegram",
      externalId: "4",
      text: "/stop",
    });
    expect(api.sent.at(-1)).toEqual({ chatId: "111", text: "Cancelled." });

    mocks.submitMessage.mockResolvedValueOnce({
      action: "rejected_secret",
      reason: "Do not send card details in chat.",
      conversationId: "c1",
    });
    await handleTelegramUpdate(
      { message: { message_id: 5, chat: { id: "111" }, text: "4111..." } },
      { api, chats: singleChat("111", runner) }
    );
    expect(api.sent.at(-1)).toEqual({
      chatId: "111",
      text: "Do not send card details in chat.",
    });
  });

  it("handles one_tap approval, handoff, and run-again callback queries", async () => {
    const { runner, mocks } = createFakeRunner();

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb1",
          data: "approve:appr-1",
          message: { chat: { id: "111" } },
        },
      },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.resolveOneTapApproval).toHaveBeenCalledWith(
      "appr-1",
      "approve"
    );
    expect(api.answered).toContain("cb1");

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb2",
          data: "cancel:appr-2",
          message: { chat: { id: "111" } },
        },
      },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.resolveOneTapApproval).toHaveBeenCalledWith("appr-2", "deny");

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb3",
          data: "resume:ho-1",
          message: { chat: { id: "111" } },
        },
      },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.resolveHandoff).toHaveBeenCalledWith("ho-1", "resumed");

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb4",
          data: "cancel-handoff:ho-2",
          message: { chat: { id: "111" } },
        },
      },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.resolveHandoff).toHaveBeenCalledWith("ho-2", "cancelled");

    await handleTelegramUpdate(
      {
        callback_query: {
          id: "cb5",
          data: "again",
          message: { chat: { id: "111" } },
        },
      },
      { api, chats: singleChat("111", runner) }
    );
    expect(mocks.submitMessage).toHaveBeenCalledWith({
      channel: "telegram",
      externalId: "cb:cb5",
      text: "again",
    });
  });

  it("renders one_tap vs full approvals, handoffs, and optional photos via createTelegramSender", async () => {
    const sender = createTelegramSender({ api, chatOf: async () => "111" });
    expect(sender.isConfigured()).toBe(true);

    await sender.sendApprovalRequest?.({
      userId: FAKE_USER_ID,
      approvalId: "a1",
      taskId: "t1",
      level: "one_tap",
      summary: "Confirm checkout",
    });
    expect(api.sent.at(-1)).toEqual({
      chatId: "111",
      text: "Confirm checkout",
      buttons: [
        { text: "Approve", data: "approve:a1" },
        { text: "Cancel", data: "cancel:a1" },
      ],
    });

    await sender.sendApprovalRequest?.({
      userId: FAKE_USER_ID,
      approvalId: "a2",
      taskId: "t1",
      level: "full",
      summary: "Confirm payment",
      approvalUrl: "https://agent.example/approve/a2",
    });
    expect(api.sent.at(-1)).toEqual({
      chatId: "111",
      text: "Confirm payment",
      buttons: [
        {
          text: "Open Approval Page",
          url: "https://agent.example/approve/a2",
        },
      ],
    });

    await sender.sendApprovalRequest?.({
      userId: FAKE_USER_ID,
      approvalId: "a3",
      taskId: "t1",
      level: "full",
      summary: "Confirm payment",
      approvalUrl: "http://127.0.0.1:4200/approve/a3",
    });
    expect(api.sent.at(-1)?.buttons).toBeUndefined();
    expect(api.sent.at(-1)?.text).toContain(
      "http://127.0.0.1:4200/approve/a3"
    );

    await sender.sendHandoffRequest?.({
      userId: FAKE_USER_ID,
      handoffId: "h1",
      taskId: "t1",
      reason: "Sign in required",
      portalUrl: "https://agent.example/portal/h1",
    });
    expect(api.sent.at(-1)?.buttons).toEqual([
      {
        text: "Open Verification Portal",
        url: "https://agent.example/portal/h1",
      },
      { text: "Resume Agent", data: "resume:h1" },
      { text: "Cancel", data: "cancel-handoff:h1" },
    ]);

    const dir = mkdtempSync(join(tmpdir(), "tg-test-"));
    tempDirs.push(dir);
    const shotPath = join(dir, "done.png");
    writeFileSync(shotPath, "fake-png");

    await sender.sendText("Order placed", {
      userId: FAKE_USER_ID,
      metadata: { screenshotPath: shotPath, showRunAgain: true },
    });
    expect(api.photos).toHaveLength(1);
    expect(api.photos[0].filePath).toBe(shotPath);
    expect(api.sent.at(-1)).toEqual({
      chatId: "111",
      text: "Run that again?",
      buttons: [{ text: "Run again", data: "again" }],
    });
  });
});

describe("terminal channel", () => {
  it("interprets pending one_tap, full approval, handoff, stop, again, and questions", () => {
    expect(interpretTerminalLine("   ")).toEqual({ kind: "ignore" });
    expect(interpretTerminalLine("/stop")).toEqual({ kind: "stop" });
    expect(interpretTerminalLine("again")).toEqual({ kind: "replay" });

    expect(
      interpretTerminalLine("y", {
        pendingApprovalId: "a1",
        pendingApprovalLevel: "one_tap",
        pendingHandoffId: null,
      })
    ).toEqual({ kind: "approve_one_tap" });

    expect(
      interpretTerminalLine("n", {
        pendingApprovalId: "a1",
        pendingApprovalLevel: "one_tap",
        pendingHandoffId: null,
      })
    ).toEqual({ kind: "deny_one_tap" });

    // Full approvals cannot be resolved via terminal y/n
    expect(
      interpretTerminalLine("y", {
        pendingApprovalId: "a2",
        pendingApprovalLevel: "full",
        pendingHandoffId: null,
      })
    ).toEqual({ kind: "message", text: "y" });

    expect(
      interpretTerminalLine("resume", {
        pendingApprovalId: null,
        pendingHandoffId: "h1",
      })
    ).toEqual({ kind: "resume_handoff" });

    // Pending question passes y/n as message answer
    expect(
      interpretTerminalLine("yes", {
        pendingApprovalId: null,
        pendingHandoffId: null,
        pendingQuestion: "Include gift wrap?",
      })
    ).toEqual({ kind: "message", text: "yes" });
  });

  it("executes terminal lines against Runner and formats sender prompts", async () => {
    const { runner, mocks } = createFakeRunner();
    const logs: string[] = [];
    const approvalLevels = new Map<string, ApprovalLevel>([["a1", "one_tap"]]);

    await handleTerminalLine("buy shoes", {
      runner,
      approvalLevels,
      log: (l) => logs.push(l),
    });
    expect(mocks.submitMessage).toHaveBeenCalledWith({
      channel: "terminal",
      text: "buy shoes",
    });
    expect(logs.at(-1)).toBe("On it.");

    mocks.status.mockResolvedValueOnce({
      activeTaskId: "t1",
      status: "waiting_approval",
      goal: "buy shoes",
      channel: "terminal",
      queuedCount: 0,
      pendingApprovalId: "a1",
      pendingHandoffId: null,
      pendingQuestion: null,
    });
    await handleTerminalLine("y", {
      runner,
      approvalLevels,
      log: (l) => logs.push(l),
    });
    expect(mocks.resolveOneTapApproval).toHaveBeenCalledWith("a1", "approve");
    expect(logs.at(-1)).toBe("Approved.");

    mocks.submitMessage.mockResolvedValueOnce({
      action: "rejected_secret",
      reason: "Card numbers must not be entered in chat.",
      conversationId: "c1",
    });
    await handleTerminalLine("4111-secret", {
      runner,
      approvalLevels,
      log: (l) => logs.push(l),
    });
    expect(logs.at(-1)).toBe("Card numbers must not be entered in chat.");

    const senderLines: string[] = [];
    const sender = createTerminalSender({ out: (l) => senderLines.push(l) });
    await sender.sendApprovalRequest?.({
      userId: FAKE_USER_ID,
      approvalId: "a1",
      taskId: "t1",
      level: "one_tap",
      summary: "Submit order",
    });
    expect(senderLines.at(-1)).toContain("reply y/n");
  });
});

describe("vapi channel", () => {
  it("exports prompt and all 10 Vapi tool definitions (9 functions + endCall)", () => {
    expect(VAPI_FIRST_MESSAGE).toBe(
      "Hi, it's your personal agent. What should I do?"
    );
    expect(VAPI_SYSTEM_PROMPT).toContain("just say agent");
    expect(VAPI_SYSTEM_PROMPT).toContain("stop_task");
    expect(VAPI_TOOLS).toHaveLength(10);
    expect(VAPI_TOOLS).toContainEqual({ type: "endCall" });
    expect(VAPI_TOOLS.map((t) => (t as { function?: { name: string } }).function?.name)).toContain("prepare_request");
    expect(VAPI_TURN_TAKING.firstMessageInterruptionsEnabled).toBe(true);
    expect(VAPI_TURN_TAKING.stopSpeakingPlan.numWords).toBe(0);
    expect(VAPI_SYSTEM_PROMPT).toContain("live conversation");
  });

  it("tags a request with who asked when several people are on one call", async () => {
    const { runner, mocks } = createFakeRunner();
    await handleVapiWebhook(
      {
        message: {
          type: "tool-calls",
          call: { id: "call-2" },
          toolCallList: [
            { id: "a", function: { name: "start_task", arguments: { goal: "weather in Edison", asked_by: "Priya" } } },
            { id: "b", function: { name: "start_task", arguments: { goal: "movies tonight", asked_by: "  " } } },
          ],
        },
      },
      "s3cret",
      { secret: "s3cret", callerOf: anyCaller({ runner }) }
    );
    expect(mocks.submitMessage).toHaveBeenNthCalledWith(1, {
      channel: "phone",
      callId: "call-2",
      text: "weather in Edison",
      askedBy: "Priya",
    });
    expect(mocks.submitMessage).toHaveBeenNthCalledWith(2, { channel: "phone", callId: "call-2", text: "movies tonight" });

    mocks.submitMessage.mockResolvedValueOnce({ action: "queued_task", taskId: "t2", conversationId: "c" });
    mocks.status.mockResolvedValueOnce({
      activeTaskId: "t1", status: "running", goal: "x", channel: "phone", queuedCount: 2,
      pendingApprovalId: null, pendingHandoffId: null, pendingQuestion: null,
    });
    const queued = await handleVapiWebhook(
      {
        message: {
          type: "tool-calls",
          call: { id: "call-2" },
          toolCallList: [{ id: "c", function: { name: "start_task", arguments: { goal: "parking", new_request: true } } }],
        },
      },
      "s3cret",
      { secret: "s3cret", callerOf: anyCaller({ runner }) }
    );
    expect(mocks.submitMessage).toHaveBeenLastCalledWith({ channel: "phone", callId: "call-2", text: "parking", newRequest: true });
    expect(JSON.stringify(queued)).toContain("2 earlier requests are answered first");
    expect(VAPI_SYSTEM_PROMPT).toContain("talking among themselves");
    expect(VAPI_SYSTEM_PROMPT).toContain("asked_by");
  });

  it("handles tool-calls, status-update, end-of-call-report, and auth in handleVapiWebhook", async () => {
    const { runner, mocks } = createFakeRunner();
    const callEvents: VapiCallEvent[] = [];

    const unauthorized = await handleVapiWebhook(
      { message: { type: "tool-calls" } },
      "wrong",
      { secret: "s3cret", callerOf: anyCaller({ runner }) }
    );
    expect(unauthorized.status).toBe(401);

    const statusUpdate = await handleVapiWebhook(
      {
        message: {
          type: "status-update",
          status: "in-progress",
          call: {
            id: "call-1",
            monitor: { controlUrl: "https://control.vapi/call-1" },
          },
        },
      },
      "s3cret",
      {
        secret: "s3cret",
        callerOf: anyCaller({
          runner,
          onCallEvent: (e) => {
            callEvents.push(e);
          },
        }),
      }
    );
    expect(statusUpdate.status).toBe(200);
    expect(mocks.setCallControlUrl).toHaveBeenCalledWith(
      "call-1",
      "https://control.vapi/call-1"
    );
    expect(callEvents[0]).toEqual({
      type: "status-update",
      vapiCallId: "call-1",
      status: "in-progress",
      controlUrl: "https://control.vapi/call-1",
    });

    const toolRes = await handleVapiWebhook(
      {
        message: {
          type: "tool-calls",
          call: { id: "call-1" },
          toolCallList: [
            {
              id: "tc1",
              function: { name: "start_task", arguments: { goal: "buy bat" } },
            },
            {
              id: "tc2",
              function: { name: "stop_task", arguments: {} },
            },
          ],
        },
      },
      "s3cret",
      { secret: "s3cret", callerOf: anyCaller({ runner }) }
    );
    expect(mocks.submitMessage).toHaveBeenCalledWith({
      channel: "phone",
      callId: "call-1",
      text: "buy bat",
    });
    expect(mocks.cancelActive).toHaveBeenCalledTimes(1);
    expect(toolRes).toEqual({
      status: 200,
      json: {
        results: [
          { toolCallId: "tc1", result: "Started." },
          { toolCallId: "tc2", result: "Cancelled the current task." },
        ],
      },
    });

    mocks.status.mockResolvedValueOnce({
      activeTaskId: "t1",
      status: "waiting_approval",
      goal: "buy bat",
      channel: "phone",
      queuedCount: 0,
      pendingApprovalId: "appr-1",
      pendingHandoffId: null,
      pendingQuestion: null,
    });
    const decideRes = await handleVapiWebhook(
      {
        message: {
          type: "tool-calls",
          call: { id: "call-1" },
          toolCallList: [
            {
              id: "tc3",
              function: {
                name: "decide",
                arguments: JSON.stringify({ decision: "approve" }),
              },
            },
          ],
        },
      },
      "s3cret",
      { secret: "s3cret", callerOf: anyCaller({ runner }) }
    );
    expect(mocks.resolveOneTapApproval).toHaveBeenCalledWith(
      "appr-1",
      "approve"
    );
    expect(decideRes.json).toEqual({
      results: [{ toolCallId: "tc3", result: "Approved." }],
    });

    await handleVapiWebhook(
      {
        message: {
          type: "end-of-call-report",
          call: { id: "call-1" },
          endedReason: "hangup",
          transcript: "hello",
        },
      },
      "s3cret",
      {
        secret: "s3cret",
        callerOf: anyCaller({
          runner,
          onCallEvent: (e) => {
            callEvents.push(e);
          },
        }),
      }
    );
    expect(callEvents.at(-1)).toEqual({
      type: "end-of-call-report",
      vapiCallId: "call-1",
      endedReason: "hangup",
      transcript: "hello",
    });
  });

  it("mounts /vapi webhook without /portal and places outbound calls via createVapiSender", async () => {
    const { runner } = createFakeRunner();
    const router = createVapiRouter({ secret: "s3cret", callerOf: anyCaller({ runner }) });

    const payload = JSON.stringify({
      message: {
        type: "tool-calls",
        toolCallList: [
          { id: "1", function: { name: "task_status", arguments: {} } },
        ],
      },
    });
    const req = Readable.from([Buffer.from(payload, "utf8")]) as Readable & {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    req.url = "/vapi";
    req.method = "POST";
    req.headers = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      "x-vapi-secret": "s3cret",
    };

    const response = await new Promise<{ status: number; body: unknown }>(
      (resolve, reject) => {
        const res = {
          statusCode: 200,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          json(body: unknown) {
            resolve({ status: this.statusCode, body });
            return this;
          },
          setHeader() {
            return this;
          },
          getHeader() {
            return undefined;
          },
        };
        router(req as any, res as any, (err?: unknown) => {
          if (err) reject(err);
          else reject(new Error("Route not handled"));
        });
      }
    );
    expect(response).toEqual({
      status: 200,
      body: {
        results: [{ toolCallId: "1", result: "No task is running right now." }],
      },
    });

    // Verify /portal is NOT mounted in createVapiRouter
    const portalReq = Readable.from([]) as Readable & {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    portalReq.url = "/portal/h1";
    portalReq.method = "GET";
    portalReq.headers = {};
    const portalHandled = await new Promise<boolean>((resolve) => {
      router(portalReq as any, {} as any, () => resolve(false));
    });
    expect(portalHandled).toBe(false);

    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (
      url: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "vapi-out-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const sender = createVapiSender({
      getControlUrl: () => "https://control.vapi/active",
      vapiApiKey: "key-123",
      vapiAssistantId: "asst-1",
      vapiPhoneNumberId: "num-1",
      phoneOf: async () => "+15550001111",
      fetchFn: fakeFetch,
    });

    await sender.sendText("Task done", { userId: FAKE_USER_ID });
    expect(fetchCalls[0].url).toBe("https://control.vapi/active");

    const callResult = await sender.placeOutboundCall?.({
      userId: FAKE_USER_ID,
      text: "Your order completed.",
    });
    expect(callResult).toEqual({ placed: true, vapiCallId: "vapi-out-1" });
    expect(fetchCalls[1].url).toBe("https://api.vapi.ai/call/phone");
  });
});

describe("panel server", () => {
  const sampleSignature: PageSignature = {
    site: "shop.local",
    url: "http://127.0.0.1:4100/checkout",
    pageType: "checkout",
    phase: "pay",
    tags: ["payment_fields"],
    goalWords: ["buy", "bat"],
    signatureHash: "sig-1",
  };

  it("summarises queued tasks, notes, retrieval, and all terminal statuses", () => {
    expect(summariseEvents([])).toEqual({
      current: null,
      queued: [],
      lastAiRun: null,
      lastReplay: null,
    });

    const events: TaskEvent[] = [
      {
        type: "task-started",
        taskId: "t1",
        conversationId: "c1",
        goal: "Buy cricket bat",
        channel: "telegram",
        mode: "ai",
        at: 1000,
      },
      {
        type: "task-queued",
        taskId: "t2",
        conversationId: "c1",
        goal: "Check order status",
        channel: "terminal",
        at: 1100,
      },
      {
        type: "retrieval",
        taskId: "t1",
        turn: 1,
        signature: sampleSignature,
        packedCount: 4,
        totalTokens: 320,
        cacheHit: false,
        at: 1200,
      },
      {
        type: "ai-call",
        taskId: "t1",
        turn: 1,
        model: "claude-opus-5-5",
        inputTokens: 500,
        outputTokens: 120,
        cacheReadTokens: 100,
        ms: 850,
        at: 1500,
      },
      {
        type: "note-added",
        taskId: "t1",
        kind: "criteria",
        text: "Order confirmation visible",
        at: 1600,
      },
      {
        type: "note-added",
        taskId: "t1",
        kind: "checked",
        text: "Selected Grade-A English Willow Bat",
        at: 1700,
      },
      {
        type: "step",
        taskId: "t1",
        turn: 1,
        index: 0,
        step: { action: "click", role: "button", name: "Buy" },
        ok: true,
        status: "ok",
        ms: 95,
        at: 1800,
      },
      {
        type: "task-finished",
        taskId: "t1",
        status: "unconfirmed",
        summary: "Submit clicked, confirmation not observed",
        turns: 1,
        ms: 2100,
        mode: "ai",
        channel: "telegram",
        at: 3100,
      },
    ];

    const s1 = summariseEvents(events);
    expect(s1.queued).toEqual([
      {
        taskId: "t2",
        goal: "Check order status",
        channel: "terminal",
        at: 1100,
      },
    ]);
    expect(s1.current).toMatchObject({
      taskId: "t1",
      aiCalls: 1,
      turns: 1,
      retrieval: {
        turn: 1,
        packedCount: 4,
        totalTokens: 320,
        cacheHit: false,
        site: "shop.local",
        pageType: "checkout",
        phase: "pay",
      },
      notes: {
        criteria: ["Order confirmation visible"],
        checked: ["Selected Grade-A English Willow Bat"],
        next: null,
      },
      finished: {
        status: "unconfirmed",
        summary: "Submit clicked, confirmation not observed",
        ms: 2100,
        turns: 1,
      },
    });

    const s2 = summariseEvents([
      ...events,
      {
        type: "task-started",
        taskId: "t2",
        conversationId: "c1",
        goal: "Check order status",
        channel: "terminal",
        mode: "replay",
        at: 4000,
      },
      {
        type: "task-finished",
        taskId: "t2",
        status: "done",
        summary: "Order confirmed",
        turns: 0,
        ms: 700,
        mode: "replay",
        channel: "terminal",
        at: 4700,
      },
    ]);
    expect(s2.queued).toEqual([]);
    expect(s2.lastReplay).toEqual({ ms: 700, aiCalls: 0, turns: 0 });
    expect(s2.current?.finished?.status).toBe("done");
  });

  it("serves /state and streams SSE events via createPanelRouter", async () => {
    const { runner, emit } = createFakeRunner();
    const router = createPanelRouter(runner);

    emit({
      type: "task-started",
      taskId: "t-sse",
      conversationId: "c1",
      goal: "Live SSE test",
      channel: "panel",
      mode: "ai",
      at: 1000,
    });

    const stateReq = new EventEmitter() as EventEmitter & {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    stateReq.url = "/state";
    stateReq.method = "GET";
    stateReq.headers = {};

    const stateJson = await new Promise<{ current: { goal: string } | null }>(
      (resolve, reject) => {
        const res = {
          json(body: unknown) {
            resolve(body as { current: { goal: string } | null });
            return this;
          },
          setHeader() {
            return this;
          },
        };
        router(stateReq as any, res as any, (err?: unknown) => {
          if (err) reject(err);
          else reject(new Error("/state route not handled"));
        });
      }
    );
    expect(stateJson.current?.goal).toBe("Live SSE test");

    const sseReq = new EventEmitter() as EventEmitter & {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    sseReq.url = "/events";
    sseReq.method = "GET";
    sseReq.headers = {};

    const chunks: string[] = [];
    const headers: Record<string, string> = {};
    let flushed = false;
    const sseRes = {
      writableEnded: false,
      setHeader(name: string, val: string) {
        headers[name] = val;
        return this;
      },
      flushHeaders() {
        flushed = true;
      },
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
      end() {
        this.writableEnded = true;
      },
    };

    router(sseReq as any, sseRes as any, () => {});
    expect(flushed).toBe(true);
    expect(headers["Content-Type"]).toBe("text/event-stream; charset=utf-8");

    emit({
      type: "note-added",
      taskId: "t-sse",
      kind: "criteria",
      text: "SSE criterion",
      at: 1200,
    });
    expect(chunks.join("")).toContain("SSE criterion");

    sseReq.emit("close");
    expect(sseRes.writableEnded).toBe(true);
  });

  it("builds full dashboard analytics, serves /api/browser/frame, and wires control APIs", async () => {
    const events: TaskEvent[] = [
      {
        type: "task-started",
        taskId: "t-a1",
        conversationId: "c1",
        goal: "Search and compare laptops",
        channel: "panel",
        mode: "ai",
        at: 1000,
      },
      {
        type: "retrieval",
        taskId: "t-a1",
        turn: 1,
        signature: sampleSignature,
        packedCount: 3,
        totalTokens: 280,
        cacheHit: true,
        at: 1100,
      },
      {
        type: "ai-call",
        taskId: "t-a1",
        turn: 1,
        model: "claude-opus-5-5",
        inputTokens: 1200,
        outputTokens: 180,
        cacheReadTokens: 800,
        ms: 620,
        at: 1300,
      },
      {
        type: "step",
        taskId: "t-a1",
        turn: 1,
        index: 0,
        step: { action: "click", role: "button", name: "Checkout" },
        ok: true,
        status: "ok",
        ms: 95,
        at: 1450,
      },
      {
        type: "step",
        taskId: "t-a1",
        turn: 1,
        index: 1,
        step: { action: "fill", role: "textbox", name: "Promo", value: "SAVE10" },
        ok: false,
        status: "failed",
        ms: 40,
        error: "Element disabled",
        at: 1500,
      },
      {
        type: "approval-requested",
        taskId: "t-a1",
        approvalId: "appr-9",
        level: "one_tap",
        summary: "Confirm order",
        channel: "panel",
        at: 1600,
      },
      {
        type: "task-finished",
        taskId: "t-a1",
        status: "done",
        summary: "Completed cleanly",
        turns: 1,
        ms: 900,
        mode: "ai",
        channel: "panel",
        at: 1900,
      },
    ];

    const dash = buildPanelDashboard(events);
    expect(dash.active?.model).toBe("claude-opus-5-5");
    expect(dash.active?.tokens).toEqual({
      input: 1200,
      output: 180,
      cacheRead: 800,
    });
    expect(dash.active?.stepCounts).toEqual({
      total: 2,
      ok: 1,
      failed: 1,
      unknown: 0,
    });
    expect(dash.active?.retrievals[0]?.tags).toEqual(["payment_fields"]);
    expect(dash.timeline.length).toBeGreaterThanOrEqual(7);
    expect(dash.history).toHaveLength(1);
    expect(dash.history[0]).toMatchObject({
      taskId: "t-a1",
      aiCalls: 1,
      stepCount: 2,
      failedSteps: 1,
      tokensTotal: 1380,
      ms: 900,
    });

    const captureLiveView = vi
      .fn<() => Promise<LiveBrowserFrame | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        png: Buffer.from("fake-png-bytes"),
        url: "http://127.0.0.1:4100/cart",
        viewport: { width: 1280, height: 720 },
        capturedAt: 5000,
      });

    const { runner, emit, mocks } = createFakeRunner({ captureLiveView });
    const router = createPanelRouter(runner);
    for (const ev of events) {
      emit(ev);
    }

    const invokePanel = (
      method: "GET" | "POST",
      url: string,
      jsonBody?: unknown
    ) => {
      const payload =
        jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined;
      const req = (
        payload !== undefined
          ? Readable.from([Buffer.from(payload, "utf8")])
          : Readable.from([])
      ) as Readable & {
        url: string;
        originalUrl: string;
        method: string;
        headers: Record<string, string>;
      };
      req.url = url;
      req.originalUrl = url;
      req.method = method;
      req.headers =
        payload !== undefined
          ? {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
            }
          : {};

      return new Promise<{
        status: number;
        headers: Record<string, string>;
        body: unknown;
      }>((resolve, reject) => {
        const headers: Record<string, string> = {};
        const res = {
          statusCode: 200,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          setHeader(name: string, val: string | string[]) {
            headers[name.toLowerCase()] = Array.isArray(val)
              ? val.join(", ")
              : String(val);
            return this;
          },
          getHeader(name: string) {
            return headers[name.toLowerCase()];
          },
          json(body: unknown) {
            resolve({ status: this.statusCode, headers, body });
            return this;
          },
          send(body: unknown) {
            resolve({ status: this.statusCode, headers, body });
            return this;
          },
          end(body?: unknown) {
            resolve({ status: this.statusCode, headers, body });
            return this;
          },
        };
        router(req as any, res as any, (err?: unknown) => {
          if (err) reject(err);
          else reject(new Error(`Unhandled route ${method} ${url}`));
        });
      });
    };

    const dashRes = await invokePanel("GET", "/api/dashboard");
    expect(dashRes.status).toBe(200);
    expect((dashRes.body as { active: { stepCounts: { total: number } } }).active.stepCounts.total).toBe(2);

    const idleFrame = await invokePanel("GET", "/api/browser/frame");
    expect(idleFrame.status).toBe(204);

    const liveFrame = await invokePanel("GET", "/api/browser/frame");
    expect(liveFrame.status).toBe(200);
    expect(liveFrame.headers["content-type"]).toBe("image/png");
    expect(liveFrame.headers["x-page-url"]).toBe("http://127.0.0.1:4100/cart");
    expect(liveFrame.headers["x-viewport-width"]).toBe("1280");
    expect(Buffer.isBuffer(liveFrame.body)).toBe(true);

    const taskRes = await invokePanel("POST", "/api/task", {
      goal: "Open willow shop",
    });
    expect(taskRes.status).toBe(200);
    expect(mocks.submitMessage).toHaveBeenCalledWith({
      channel: "panel",
      text: "Open willow shop",
    });

    const cancelRes = await invokePanel("POST", "/api/cancel");
    expect(cancelRes.body).toEqual({ cancelled: true });
    expect(mocks.cancelActive).toHaveBeenCalledTimes(1);

    const approveRes = await invokePanel("POST", "/api/approval", {
      approvalId: "appr-9",
      decision: "approve",
    });
    expect(approveRes.body).toEqual({ ok: true });
    expect(mocks.resolveOneTapApproval).toHaveBeenCalledWith(
      "appr-9",
      "approve"
    );
  });
});
