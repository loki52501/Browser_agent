import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelSender } from "../src/channels/Channel";
import type {
  ApprovalRecord,
  CompletionVerdict,
  FinishClaim,
  TaskRecord,
  ToolCallRecord,
} from "../src/model/types";
import { verifyTaskCompletion } from "../src/runner/completion";
import { OutboxWorker, type OutboxSender } from "../src/runner/outbox";
import { FakeLlm } from "./fakes/llm";
import { FAKE_USER_ID, FakeStore } from "./fakes/store";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = "2026-12-01T10:00:00.000Z";
  return {
    id: "task-1",
    userId: FAKE_USER_ID,
    conversationId: "conv-1",
    channel: "telegram",
    mode: "ai",
    goal: "Find the cheapest Grade-A cricket bat price",
    status: "running",
    checkpoint: {
      goal: "Find the cheapest Grade-A cricket bat price",
      criteria: ["Price for Grade-A cricket bat is confirmed on the product page"],
      checked: [],
      next: "INTERNAL_REASONING: compare bat prices carefully before finishing",
      inflightStep: null,
      finishRejections: 0,
    },
    pendingQuestion: null,
    summary: null,
    turnCount: 3,
    consecutiveFailedTurns: 0,
    skillId: null,
    scope: "action",
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

function makeToolCall(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: "tc-look-1",
    taskId: "task-1",
    llmCallId: "llm-1",
    turn: 2,
    toolName: "look",
    args: {},
    resultText: "Product: Grade-A Bat\nPrice:   $129.00\nIn Stock",
    resultJson: { url: "https://shop.example/bat", price: "$129.00" },
    isError: false,
    screenshotPath: null,
    durationMs: 40,
    createdAt: "2026-12-01T10:01:00.000Z",
    ...overrides,
  };
}

function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "app-1",
    taskId: "task-1",
    toolCallId: "tc-act-pay",
    level: "full",
    status: "used",
    step: { action: "click", role: "button", name: "Place order" },
    site: "shop.example",
    summary: "Place order for $129.00",
    tokenHash: "hash-1",
    failedAttempts: 0,
    expiresAt: "2026-12-01T10:10:00.000Z",
    resolvedAt: "2026-12-01T10:01:20.000Z",
    usedAt: "2026-12-01T10:01:25.000Z",
    facts: null,
    createdAt: "2026-12-01T10:01:00.000Z",
    ...overrides,
  };
}

describe("verifyTaskCompletion (§6 two-stage completion verifier)", () => {
  it("with no criteria noted, checks the claim against the owner's goal instead of refusing it", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({
      verdict: "met",
      reason: "The product page shows $129.00.",
    });
    const task = makeTask({
      goal: "Find the price of the Grade-A bat",
      checkpoint: {
        goal: "Find the price of the Grade-A bat",
        criteria: [],
        checked: [],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      },
    });
    const claim: FinishClaim = {
      status: "done",
      summary: "Price is $129.00",
      evidence: [{ criterion: "Price", toolCallId: "tc-look-1", quote: "Price: $129.00" }],
    };

    const result = await verifyTaskCompletion({ task, claim, toolCalls: [makeToolCall()], approvals: [], llm });

    expect(result).toMatchObject({ accepted: true, terminalStatus: "done" });
    expect(llm.jsonRequests).toHaveLength(1);
    const payload = JSON.parse(llm.jsonRequests[0].prompt.slice(llm.jsonRequests[0].prompt.indexOf("{")));
    expect(payload.criteria).toEqual(["Fully answer the owner's request: Find the price of the Grade-A bat"]);
  });

  it("with no criteria noted, still refuses an order goal that has no used approval", async () => {
    const llm = new FakeLlm();
    const task = makeTask({
      goal: "Order one Grade-A cricket bat",
      checkpoint: {
        goal: "Order one Grade-A cricket bat",
        criteria: [],
        checked: [],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      },
    });
    const claim: FinishClaim = {
      status: "done",
      summary: "Order placed.",
      evidence: [{ criterion: "Order", toolCallId: "tc-look-1", quote: "Price: $129.00" }],
    };

    const result = await verifyTaskCompletion({ task, claim, toolCalls: [makeToolCall()], approvals: [], llm });

    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.rejectionReason).toMatch(/approval/i);
    expect(llm.jsonRequests).toHaveLength(0);
  });

  it("rejects when inflightStep is non-null or a toolCall has outcome_unknown", async () => {
    const llm = new FakeLlm();

    const inflightTask = makeTask({
      checkpoint: {
        goal: "Find price",
        criteria: ["Confirm price"],
        checked: [],
        next: "",
        inflightStep: {
          step: { action: "click", role: "button", name: "Next" },
          toolCallId: "tc-2",
          startedAt: "2026-12-01T10:01:00.000Z",
        },
        finishRejections: 0,
      },
    });

    const r1 = await verifyTaskCompletion({
      task: inflightTask,
      claim: {
        status: "done",
        summary: "Done",
        evidence: [
          { criterion: "Confirm price", toolCallId: "tc-look-1", quote: "$129.00" },
        ],
      },
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(r1.accepted).toBe(false);
    expect(llm.jsonRequests).toHaveLength(0);

    const unknownToolCall = makeToolCall({
      id: "tc-act-unknown",
      toolName: "act",
      resultText: "Step outcome unknown",
      resultJson: { status: "outcome_unknown" },
    });

    const r2 = await verifyTaskCompletion({
      task: makeTask(),
      claim: {
        status: "done",
        summary: "Done",
        evidence: [
          { criterion: "Confirm price", toolCallId: "tc-look-1", quote: "$129.00" },
        ],
      },
      toolCalls: [makeToolCall(), unknownToolCall],
      approvals: [],
      llm,
    });
    expect(r2.accepted).toBe(false);
    if (!r2.accepted) {
      expect(r2.rejectionReason).toMatch(/outcome_unknown/i);
    }
    expect(llm.jsonRequests).toHaveLength(0);
  });

  it("rejects fabricated quotes not present in the cited tool call", async () => {
    const llm = new FakeLlm();
    const task = makeTask();
    const claim: FinishClaim = {
      status: "done",
      summary: "The bat costs $49.00.",
      evidence: [
        {
          criterion: "Price for Grade-A cricket bat is confirmed",
          toolCallId: "tc-look-1",
          quote: "Price: $49.00",
        },
      ],
    };

    const result = await verifyTaskCompletion({
      task,
      claim,
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });

    expect(result.accepted).toBe(false);
    if (!result.accepted) {
      expect(result.rejectionReason).toContain("Price: $49.00");
    }
    expect(llm.jsonRequests).toHaveLength(0);
  });

  it("accepts valid whitespace-normalized quote and second-opinion met verdict as done", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({
      verdict: "met",
      reason: "Confirmed price $129.00 on product page.",
    });

    const task = makeTask();
    const claim: FinishClaim = {
      status: "done",
      summary: "Grade-A cricket bat is $129.00 and in stock.",
      evidence: [
        {
          criterion: "Price for Grade-A cricket bat is confirmed on the product page",
          toolCallId: "tc-look-1",
          quote: "Price: $129.00",
        },
      ],
    };

    const result = await verifyTaskCompletion({
      task,
      claim,
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });

    expect(result).toMatchObject({
      accepted: true,
      terminalStatus: "done",
      summary: "Grade-A cricket bat is $129.00 and in stock.",
    });
    expect(llm.jsonRequests).toHaveLength(1);
  });

  it("does not demand an approval when the goal only forbids buying (\"Do not buy anything\")", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" });
    const goal = "Check seat availability at two theaters and tell me the best option. Do not buy anything.";
    const task = makeTask({
      goal,
      checkpoint: {
        goal,
        criteria: ["Check seats at 2-3 theaters; recommend the best; do not buy"],
        checked: [],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      },
    });
    const result = await verifyTaskCompletion({
      task,
      claim: {
        status: "done",
        summary: "Bay Street is nearly sold out.",
        evidence: [{ criterion: "Check seats at 2-3 theaters; recommend the best; do not buy", toolCallId: "tc-look-1", quote: "Price: $129.00" }],
      },
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(result).toMatchObject({ accepted: true });
  });

  it("does not demand an approval when the goal only asks to send the answer to the owner", async () => {
    const goal = "Which theater near Berkeley has the most back-row seats? Send me the answer on Telegram.";
    const task = makeTask({
      goal,
      checkpoint: {
        goal,
        criteria: ["Identify the theater and send answer via Telegram"],
        checked: [],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      },
    });
    const result = await verifyTaskCompletion({
      task,
      claim: {
        status: "done",
        summary: "Regal Jack London.",
        evidence: [{ criterion: "Identify the theater and send answer via Telegram", toolCallId: "tc-look-1", quote: "Price: $129.00" }],
      },
      toolCalls: [makeToolCall()],
      approvals: [],
      llm: new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" }),
    });
    expect(result).toMatchObject({ accepted: true });
  });

  it("does not demand an approval for a look-up task even when its goal mentions an order", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" });
    const task = makeTask({ goal: "Find out how to order tickets for the 8pm show", scope: "lookup" });
    const result = await verifyTaskCompletion({
      task,
      claim: {
        status: "done",
        summary: "Tickets are ordered on Fandango.",
        evidence: [{ criterion: "Price for Grade-A cricket bat is confirmed on the product page", toolCallId: "tc-look-1", quote: "Price: $129.00" }],
      },
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(result).toMatchObject({ accepted: true });
  });

  it("accepts screenshot evidence citing an observe that had a screenshot, and rejects one without", async () => {
    const criterion = "Price for Grade-A cricket bat is confirmed on the product page";
    const claim: FinishClaim = {
      status: "done",
      summary: "Front row free at 4:45p.",
      evidence: [{ criterion, toolCallId: "[toolCallId: tc-look-1]", quote: "blue free seats in the front row of the 4:45p map", source: "screenshot" }],
    };
    const withShot = await verifyTaskCompletion({
      task: makeTask(),
      claim,
      toolCalls: [makeToolCall({ toolName: "observe", screenshotPath: "shots/t1.png" })],
      approvals: [],
      llm: new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" }),
    });
    expect(withShot).toMatchObject({ accepted: true });

    const withoutShot = await verifyTaskCompletion({
      task: makeTask(),
      claim,
      toolCalls: [makeToolCall({ toolName: "observe", screenshotPath: null })],
      approvals: [],
      llm: new FakeLlm(),
    });
    expect(withoutShot).toMatchObject({ accepted: false });
    expect((withoutShot as { rejectionReason?: string }).rejectionReason).toContain("had a screenshot");
  });

  it("rejects payment/order goal without a used approval and a subsequent look", async () => {
    const llm = new FakeLlm();
    const orderTask = makeTask({
      goal: "Order one Grade-A cricket bat",
      checkpoint: {
        goal: "Order one Grade-A cricket bat",
        criteria: ["Order confirmation number is visible"],
        checked: [],
        next: "",
        inflightStep: null,
        finishRejections: 0,
      },
    });
    const claim: FinishClaim = {
      status: "done",
      summary: "Order #ORD-991 placed.",
      evidence: [
        {
          criterion: "Order confirmation number is visible",
          toolCallId: "tc-look-order",
          quote: "Order #ORD-991",
        },
      ],
    };

    // Case 1: no used approval at all
    const earlyLook = makeToolCall({
      id: "tc-look-order",
      turn: 2,
      resultText: "Order #ORD-991 confirmed",
      createdAt: "2026-12-01T10:01:00.000Z",
    });
    const rNoApproval = await verifyTaskCompletion({
      task: orderTask,
      claim,
      toolCalls: [earlyLook],
      approvals: [],
      llm,
    });
    expect(rNoApproval.accepted).toBe(false);
    expect(llm.jsonRequests).toHaveLength(0);

    // Case 2: used approval exists, but look happened BEFORE usedAt and before gated act
    const actPay = makeToolCall({
      id: "tc-act-pay",
      turn: 3,
      toolName: "act",
      resultText: "Clicked Place order",
      resultJson: { status: "ok" },
      createdAt: "2026-12-01T10:01:26.000Z",
    });
    const approval = makeApproval({
      toolCallId: "tc-act-pay",
      usedAt: "2026-12-01T10:01:25.000Z",
    });

    const rNoPostLook = await verifyTaskCompletion({
      task: orderTask,
      claim,
      toolCalls: [earlyLook, actPay],
      approvals: [approval],
      llm,
    });
    expect(rNoPostLook.accepted).toBe(false);
    expect(llm.jsonRequests).toHaveLength(0);

    // Case 3: used approval + look AFTER gated act/usedAt -> proceeds to LLM and succeeds
    const postLook = makeToolCall({
      id: "tc-look-order",
      turn: 4,
      resultText: "Thank you! Order #ORD-991 confirmed.",
      createdAt: "2026-12-01T10:01:30.000Z",
    });
    llm.queueJsonData<CompletionVerdict>({
      verdict: "met",
      reason: "Order confirmation #ORD-991 observed after approved payment step.",
    });

    const rValid = await verifyTaskCompletion({
      task: orderTask,
      claim,
      toolCalls: [actPay, postLook],
      approvals: [approval],
      llm,
    });
    expect(rValid).toMatchObject({
      accepted: true,
      terminalStatus: "done",
    });
    expect(llm.jsonRequests).toHaveLength(1);
  });

  it("feeds back not_met twice then terminates as unconfirmed on the third attempt", async () => {
    const llm = new FakeLlm()
      .queueJsonData<CompletionVerdict>({
        verdict: "not_met",
        reason: "Missing shipping address confirmation.",
      })
      .queueJsonData<CompletionVerdict>({
        verdict: "not_met",
        reason: "Still missing shipping address confirmation.",
      })
      .queueJsonData<CompletionVerdict>({
        verdict: "not_met",
        reason: "Shipping address still not confirmed.",
      });

    const claim: FinishClaim = {
      status: "done",
      summary: "Bat selected.",
      evidence: [
        {
          criterion: "Price for Grade-A cricket bat is confirmed on the product page",
          toolCallId: "tc-look-1",
          quote: "Price: $129.00",
        },
      ],
    };

    const r0 = await verifyTaskCompletion({
      task: makeTask(),
      claim,
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(r0).toMatchObject({
      accepted: false,
      rejectionReason: "Missing shipping address confirmation.",
    });

    const taskAfter1 = makeTask();
    taskAfter1.checkpoint.finishRejections = 1;
    const r1 = await verifyTaskCompletion({
      task: taskAfter1,
      claim,
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(r1).toMatchObject({
      accepted: false,
      rejectionReason: "Still missing shipping address confirmation.",
    });

    const taskAfter2 = makeTask();
    taskAfter2.checkpoint.finishRejections = 2;
    const r2 = await verifyTaskCompletion({
      task: taskAfter2,
      claim,
      toolCalls: [makeToolCall()],
      approvals: [],
      llm,
    });
    expect(r2).toMatchObject({
      accepted: true,
      terminalStatus: "unconfirmed",
    });
    if (r2.accepted) {
      expect(r2.summary).toContain("Shipping address still not confirmed.");
    }
  });

  describe("a cannot_tell verdict", () => {
    const doneClaim: FinishClaim = {
      status: "done",
      summary: "Submitted request.",
      evidence: [
        {
          criterion: "Price for Grade-A cricket bat is confirmed on the product page",
          toolCallId: "tc-look-1",
          quote: "Price: $129.00",
        },
      ],
    };
    const reason = "Only one evidence quote is cited; the other listed items have no cited evidence.";

    async function verifyAfterRejections(finishRejections: number) {
      const task = makeTask();
      task.checkpoint.finishRejections = finishRejections;
      return verifyTaskCompletion({
        task,
        claim: doneClaim,
        toolCalls: [makeToolCall()],
        approvals: [],
        llm: new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "cannot_tell", reason }),
      });
    }

    it("sends the checker's reason back to the lead while under the rejection cap", async () => {
      expect(await verifyAfterRejections(1)).toMatchObject({ accepted: false, rejectionReason: reason });
    });

    it("ends as unconfirmed once the rejection cap is reached", async () => {
      const result = await verifyAfterRejections(2);
      expect(result).toMatchObject({ accepted: true, terminalStatus: "unconfirmed" });
      if (result.accepted) {
        expect(result.summary).toContain("Submitted request.");
        expect(result.summary).toContain(reason);
      }
    });
  });

  describe("a could_not claim", () => {
    function couldNotTask(): TaskRecord {
      return makeTask({
        checkpoint: {
          goal: "Find an in-stock Grade-A cricket bat",
          criteria: ["Find an in-stock Grade-A cricket bat"],
          checked: [
            {
              item: "Grade-A Short Handle",
              result: "Out of stock",
              addedAt: "2026-12-01T10:01:00.000Z",
            },
          ],
          next: "",
          inflightStep: null,
          finishRejections: 0,
        },
      });
    }

    function verifyCouldNot(llm: FakeLlm) {
      return verifyTaskCompletion({
        task: couldNotTask(),
        claim: {
          status: "could_not",
          summary: "No Grade-A cricket bats are currently in stock.",
          evidence: [],
          checkedRefs: ["Grade-A Short Handle"],
        },
        toolCalls: [makeToolCall({ resultText: "Grade-A Short Handle: Out of stock" })],
        approvals: [],
        llm,
      });
    }

    it("ends as could_not when the checker finds the claim accurate", async () => {
      const llm = new FakeLlm().queueJsonData<CompletionVerdict>({
        verdict: "met",
        reason: "All listed Grade-A bats were verified out of stock.",
      });
      expect(await verifyCouldNot(llm)).toMatchObject({ accepted: true, terminalStatus: "could_not" });
    });

    it("is sent back to the lead when the checker finds the goal was reachable", async () => {
      const reason = "The final page view shows a Grade-A bat in stock.";
      const llm = new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "not_met", reason });
      expect(await verifyCouldNot(llm)).toMatchObject({ accepted: false, rejectionReason: reason });
    });

    it("asks the checker to judge the claimed status, not the criteria alone", async () => {
      const llm = new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" });
      await verifyCouldNot(llm);
      expect(llm.jsonRequests[0].system).toMatch(/verdict judges the claimed status/i);
    });
  });

  it("never includes internal agent reasoning or turns in the second-opinion prompt", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({
      verdict: "met",
      reason: "Confirmed.",
    });

    const task = makeTask();
    task.checkpoint.next = "SECRET_INTERNAL_NEXT_STEP_THOUGHT";

    await verifyTaskCompletion({
      task,
      claim: {
        status: "done",
        summary: "Price is $129.00",
        evidence: [
          {
            criterion: "Price for Grade-A cricket bat is confirmed on the product page",
            toolCallId: "tc-look-1",
            quote: "Price: $129.00",
          },
        ],
      },
      toolCalls: [
        makeToolCall({
          id: "tc-act-internal",
          toolName: "act",
          turn: 1,
          resultText: "SECRET_TURN_1_REASONING_TEXT",
        }),
        makeToolCall(),
      ],
      approvals: [],
      llm,
    });

    expect(llm.jsonRequests).toHaveLength(1);
    const req = llm.jsonRequests[0];
    expect(req.prompt).not.toContain("SECRET_INTERNAL_NEXT_STEP_THOUGHT");
    expect(req.prompt).not.toContain("SECRET_TURN_1_REASONING_TEXT");
    expect(req.prompt).toContain("Find the cheapest Grade-A cricket bat price");
    expect(req.prompt).toContain("Price: $129.00");
    expect(req.prompt).toContain("finalPageView");
  });

  it("tells the checker which tool and pages each quote came from, and today's date", async () => {
    const llm = new FakeLlm().queueJsonData<CompletionVerdict>({ verdict: "met", reason: "ok" });
    const criterion = "Report today's Louvre opening hours from louvre.fr";
    const louvre = "https://www.louvre.fr/en/visit/hours-admission";
    const toolCalls = [
      makeToolCall({
        id: "tc-read",
        toolName: "read_page",
        resultText: `[page 1] read · ${louvre}\nThe museum is closed all day`,
        resultJson: {
          reads: [
            { url: louvre, status: "read", title: "Hours", chars: 30 },
            { url: "https://app.example/shell", status: "needs_browser", title: null, chars: 0 },
          ],
          refused: [],
        },
      }),
      makeToolCall({
        id: "tc-search",
        toolName: "web_search",
        resultText: "Closed Tuesday",
        resultJson: { urls: [louvre, "https://travel.example/louvre"], results: [] },
      }),
      makeToolCall({
        id: "tc-script",
        toolName: "run_script",
        resultText: "Script value: open 9:00 a.m. to 6:00 p.m.",
        resultJson: { status: "ok", calls: [] },
      }),
      makeToolCall({
        id: "tc-script-read",
        toolName: "read_page",
        parentToolCallId: "tc-script",
        resultText: "9:00 a.m. to 6:00 p.m.",
        resultJson: { reads: [{ url: "https://www.louvre.fr/en/visit", status: "read", title: "Visit", chars: 22 }] },
      }),
      makeToolCall({
        id: "tc-observe",
        toolName: "observe",
        resultText: "Last entry: 1 hour before closing",
        resultJson: { snapshot: { url: louvre, title: "Hours", elements: [] } },
      }),
    ];

    await verifyTaskCompletion({
      task: makeTask({ scope: "lookup" }),
      claim: {
        status: "done",
        summary: "The Louvre is closed all day today.",
        evidence: [
          { criterion, toolCallId: "tc-read", quote: "The museum is closed all day" },
          { criterion, toolCallId: "tc-search", quote: "Closed Tuesday" },
          { criterion, toolCallId: "[toolCallId: tc-script]", quote: "open 9:00 a.m. to 6:00 p.m." },
          { criterion, toolCallId: "tc-observe", quote: "Last entry: 1 hour before closing" },
        ],
      },
      toolCalls,
      approvals: [],
      llm,
      now: new Date("2026-12-08T12:00:00.000Z"),
    });

    const prompt = llm.jsonRequests[0].prompt;
    const payload = JSON.parse(prompt.slice(prompt.indexOf("{")));
    expect(payload.evidence.map((e: { tool: string; urls: string[] }) => [e.tool, e.urls])).toEqual([
      ["read_page", [louvre]],
      ["web_search", [louvre, "https://travel.example/louvre"]],
      ["run_script", ["https://www.louvre.fr/en/visit"]],
      ["observe", [louvre]],
    ]);
    expect(prompt).toMatch(/Tuesday,? 8 December 2026/);
  });
});

describe("OutboxWorker (transactional outbox dispatcher)", () => {
  const workers: OutboxWorker[] = [];

  afterEach(async () => {
    while (workers.length > 0) {
      const w = workers.pop()!;
      await w.stop();
    }
  });

  function createMockSender(
    channel: OutboxSender["channel"],
    overrides: Partial<OutboxSender> = {}
  ): OutboxSender & {
    texts: Array<{ text: string; opts?: unknown }>;
    approvals: Array<unknown>;
    handoffs: Array<unknown>;
    callbacks: Array<unknown>;
  } {
    const texts: Array<{ text: string; opts?: unknown }> = [];
    const approvals: Array<unknown> = [];
    const handoffs: Array<unknown> = [];
    const callbacks: Array<unknown> = [];

    return {
      channel,
      texts,
      approvals,
      handoffs,
      callbacks,
      isConfigured: () => true,
      sendText: vi.fn(async (text, opts) => {
        texts.push({ text, opts });
      }),
      sendApprovalRequest: vi.fn(async (prompt) => {
        approvals.push(prompt);
      }),
      sendHandoffRequest: vi.fn(async (prompt) => {
        handoffs.push(prompt);
      }),
      placeOutboundCall: vi.fn(async (req) => {
        callbacks.push(req);
        return { placed: true, vapiCallId: "vapi-call-1" };
      }),
      ...overrides,
    };
  }

  it("delivers pending rows across kinds and marks them sent", async () => {
    const store = new FakeStore();
    const t0 = new Date("2026-12-01T12:00:00.000Z");

    const telegramSender = createMockSender("telegram");
    // Verify ChannelSender structural compatibility with OutboxSender
    const asChannelSender: ChannelSender = telegramSender;
    const worker = new OutboxWorker({ store });
    workers.push(worker);
    worker.registerSender(asChannelSender);

    const rowText = await store.outbox.enqueue({
      taskId: "t1",
      conversationId: "c1",
      channel: "telegram",
      kind: "text",
      payload: { text: "Task complete!" },
      nextAttemptAt: t0,
    });
    const rowApproval = await store.outbox.enqueue({
      taskId: "t1",
      channel: "telegram",
      kind: "approval_request",
      payload: {
        approvalId: "app-1",
        taskId: "t1",
        level: "full",
        summary: "Pay $42.00",
        approvalUrl: "https://example.test/approve/abc",
      },
      nextAttemptAt: t0,
    });
    const rowHandoff = await store.outbox.enqueue({
      taskId: "t1",
      channel: "telegram",
      kind: "handoff_request",
      payload: {
        handoffId: "ho-1",
        taskId: "t1",
        reason: "Login required",
        portalUrl: "https://example.test/portal/xyz",
      },
      nextAttemptAt: t0,
    });
    const rowQuestion = await store.outbox.enqueue({
      taskId: "t1",
      channel: "telegram",
      kind: "question",
      payload: { question: "Which size do you want?" },
      nextAttemptAt: t0,
    });

    const delivered = await worker.dispatchOnce(t0);
    expect(delivered).toBe(4);
    expect(telegramSender.texts).toHaveLength(2);
    expect(telegramSender.texts[0].text).toBe("Task complete!");
    expect(telegramSender.texts[1].text).toBe("Which size do you want?");
    expect(telegramSender.approvals).toHaveLength(1);
    expect(telegramSender.handoffs).toHaveLength(1);

    const stored = await store.outbox.listByTask("t1");
    expect(stored.map((r) => r.id)).toEqual([
      rowText.id,
      rowApproval.id,
      rowHandoff.id,
      rowQuestion.id,
    ]);
    for (const row of stored) {
      expect(row.status).toBe("sent");
      expect(row.sentAt).toBe(t0.toISOString());
    }
  });

  it("retries with exponential backoff on transient failures then marks failed", async () => {
    const store = new FakeStore();
    const t0 = new Date("2026-12-01T12:00:00.000Z");

    const failingSender = createMockSender("telegram", {
      sendText: vi.fn(async () => {
        throw new Error("Telegram 503");
      }),
    });

    const worker = new OutboxWorker({
      store,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
    });
    workers.push(worker);
    worker.registerSender(failingSender);

    await store.outbox.enqueue({
      taskId: "t-fail",
      channel: "telegram",
      kind: "text",
      payload: { text: "Hello" },
      maxAttempts: 3,
      nextAttemptAt: t0,
    });

    // Attempt 1 fails -> nextAttemptAt = t0 + 1000ms
    expect(await worker.dispatchOnce(t0)).toBe(0);
    let rows = await store.outbox.listByTask("t-fail");
    expect(rows[0].status).toBe("pending");
    expect(rows[0].attempts).toBe(1);
    expect(rows[0].lastError).toBe("Telegram 503");
    expect(rows[0].nextAttemptAt).toBe(new Date(t0.getTime() + 1_000).toISOString());

    // Before backoff expires, nothing is claimed
    expect(await worker.dispatchOnce(new Date(t0.getTime() + 500))).toBe(0);
    expect(failingSender.sendText).toHaveBeenCalledTimes(1);

    // Attempt 2 at t0 + 1000ms fails -> nextAttemptAt = t0 + 1000 + 2000ms
    const t1 = new Date(t0.getTime() + 1_000);
    expect(await worker.dispatchOnce(t1)).toBe(0);
    rows = await store.outbox.listByTask("t-fail");
    expect(rows[0].status).toBe("pending");
    expect(rows[0].attempts).toBe(2);
    expect(rows[0].nextAttemptAt).toBe(new Date(t1.getTime() + 2_000).toISOString());

    // Attempt 3 at t0 + 3000ms exhausts maxAttempts -> status = failed
    const t2 = new Date(t1.getTime() + 2_000);
    expect(await worker.dispatchOnce(t2)).toBe(0);
    rows = await store.outbox.listByTask("t-fail");
    expect(rows[0].status).toBe("failed");
    expect(rows[0].attempts).toBe(3);
  });

  it("retries failed callback once then enqueues Telegram fallback text row", async () => {
    const store = new FakeStore();
    const t0 = new Date("2026-12-01T12:00:00.000Z");

    const phoneSender = createMockSender("phone", {
      placeOutboundCall: vi.fn(async () => ({
        placed: false,
        error: "Owner did not answer",
      })),
    });
    const telegramSender = createMockSender("telegram");

    const worker = new OutboxWorker({ store, baseBackoffMs: 1_000 });
    workers.push(worker);
    worker.registerSender(phoneSender);
    worker.registerSender(telegramSender);

    const callbackRow = await store.outbox.enqueue({
      taskId: "t-cb",
      conversationId: "conv-cb",
      channel: "phone",
      kind: "callback",
      payload: {
        text: "Your order is complete.",
        fallbackChannel: "telegram",
      },
      maxAttempts: 2,
      nextAttemptAt: t0,
    });

    // First attempt: placed=false -> scheduled for retry, no Telegram fallback yet
    expect(await worker.dispatchOnce(t0)).toBe(0);
    let rows = await store.outbox.listByTask("t-cb");
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].attempts).toBe(1);

    // Second attempt: exhausted -> callback failed AND Telegram fallback enqueued
    const t1 = new Date(t0.getTime() + 1_000);
    expect(await worker.dispatchOnce(t1)).toBe(0);
    rows = await store.outbox.listByTask("t-cb");
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe(callbackRow.id);
    expect(rows[0].status).toBe("failed");

    const fallbackRow = rows[1];
    expect(fallbackRow.channel).toBe("telegram");
    expect(fallbackRow.kind).toBe("text");
    expect(fallbackRow.status).toBe("pending");
    expect(fallbackRow.payload.text).toBe("Your order is complete.");

    // Next dispatch delivers the Telegram fallback and marks it sent
    expect(await worker.dispatchOnce(t1)).toBe(1);
    expect(telegramSender.texts).toHaveLength(1);
    expect(telegramSender.texts[0].text).toBe("Your order is complete.");
    rows = await store.outbox.listByTask("t-cb");
    expect(rows[1].status).toBe("sent");
  });

  it("survives a simulated process restart via FakeStore.clone() without double delivery", async () => {
    const storeBeforeRestart = new FakeStore();
    const t0 = new Date("2026-12-01T12:00:00.000Z");

    await storeBeforeRestart.outbox.enqueue({
      id: "row-1",
      taskId: "t-restart",
      channel: "telegram",
      kind: "text",
      payload: { text: "First message" },
      nextAttemptAt: t0,
    });
    await storeBeforeRestart.outbox.enqueue({
      id: "row-2",
      taskId: "t-restart",
      channel: "telegram",
      kind: "text",
      payload: { text: "Second message" },
      nextAttemptAt: t0,
    });

    let callCount = 0;
    const senderBefore = createMockSender("telegram", {
      sendText: vi.fn(async () => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error("Process dying during second send");
        }
      }),
    });

    const worker1 = new OutboxWorker({ store: storeBeforeRestart, baseBackoffMs: 500 });
    workers.push(worker1);
    worker1.registerSender(senderBefore);

    expect(await worker1.dispatchOnce(t0)).toBe(1);
    await worker1.stop();

    // Simulate process restart with cloned store state and fresh worker/sender
    const storeAfterRestart = storeBeforeRestart.clone();
    const senderAfter = createMockSender("telegram");
    const worker2 = new OutboxWorker({ store: storeAfterRestart, baseBackoffMs: 500 });
    workers.push(worker2);
    worker2.registerSender(senderAfter);

    const t1 = new Date(t0.getTime() + 500);
    expect(await worker2.dispatchOnce(t1)).toBe(1);

    expect(senderAfter.texts).toHaveLength(1);
    expect(senderAfter.texts[0].text).toBe("Second message");

    const allRows = await storeAfterRestart.outbox.listByTask("t-restart");
    expect(allRows.every((r) => r.status === "sent")).toBe(true);
  });

  it("polls via start() and shuts down cleanly on stop()", async () => {
    const store = new FakeStore();
    const sender = createMockSender("terminal");
    const worker = new OutboxWorker({ store, pollIntervalMs: 10 });
    workers.push(worker);
    worker.registerSender(sender);

    await store.outbox.enqueue({
      taskId: "t-poll",
      channel: "terminal",
      kind: "text",
      payload: { text: "Polled message" },
    });

    worker.start();
    await vi.waitFor(() => {
      expect(sender.texts).toHaveLength(1);
    });
    await worker.stop();
    expect(sender.texts[0].text).toBe("Polled message");
  });
});
