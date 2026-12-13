import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { generateTotpCode } from "../src/auth/crypto";
import { AuthServiceImpl } from "../src/auth/service";
import type { TaskEvent } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

const TEST_ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const DECLINED_PAGE_TEXT =
  "Payment Declined: Card authorization failed. Order was NOT placed.";

function findToolCallIdAt(
  req: LlmCallRequest,
  toolName: string,
  which: "first" | "last"
): string {
  const matches: string[] = [];
  for (const msg of req.messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.name === toolName) {
        matches.push(block.id);
      }
    }
  }
  if (matches.length === 0) {
    throw new Error(`No tool_use found for "${toolName}"`);
  }
  return which === "first" ? matches[0] : matches[matches.length - 1];
}

async function setupCheckoutFixture(llm: FakeLlm) {
  const store = new FakeStore();
  const shopUrl = "http://127.0.0.1:4100";
  const auth = new AuthServiceImpl({
    store,
    encryptionKey: TEST_ENCRYPTION_KEY,
  });
  await auth.setPasscode("4321");
  const totp = await auth.setupTotp("owner@example.com", "CompletionFixture");

  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/checkout`,
    pages: {
      "/checkout": {
        title: "Checkout",
        elements: [{ ref: "b1", role: "button", name: "Place order" }],
        pageText: "Cart: Studio Headphones\nOrder Total: $89.00\nReady to place order.",
      },
      "/order-error": {
        title: "Payment Error",
        elements: [],
        pageText: DECLINED_PAGE_TEXT,
      },
    },
    transitions: {
      "/checkout|button|Place order": "/order-error",
    },
  });

  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    auth,
  });

  const approvalIds: string[] = [];
  runner.onEvent((ev: TaskEvent) => {
    if (ev.type === "approval-requested") {
      approvalIds.push(ev.approvalId);
      setTimeout(() => {
        void runner.submitApprovalDecision({
          approvalId: ev.approvalId,
          decision: "approve",
          passcode: "4321",
          secondFactorCode: generateTotpCode(totp.secretBase32),
        });
      }, 10);
    }
  });

  return { store, auth, engine, runner, approvalIds };
}

describe("§11 Completion fixture (checkout $89.00 -> Place order -> payment declined error page)", () => {
  it("1. Rejects finish(status: 'done') in code check when quoting old cart text before post-approval look or fabricating an order number", async () => {
    const llm = new FakeLlm();
    const { store, engine, runner, approvalIds } = await setupCheckoutFixture(llm);
    const criterion = "Place order for $89.00 and confirm order placement";

    // Turn 1: record criterion and inspect checkout ($89.00).
    llm.queueToolCall("note", { kind: "criteria", text: criterion });
    llm.queueToolCall("look", {});

    // Turn 2: click "Place order" (gated by DeterministicGate + AuthServiceImpl -> transitions to /order-error).
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });

    // Turn 3: model tries finish(done) quoting old checkout "$89.00" WITHOUT post-approval look -> rejected by code check.
    llm.queueCall((req) => {
      const checkoutLookId = findToolCallIdAt(req, "look", "first");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Order placed for $89.00.",
              evidence: [
                {
                  criterion,
                  toolCallId: checkoutLookId,
                  quote: "Order Total: $89.00",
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

    // Turn 4: model takes post-approval look -> sees DECLINED_PAGE_TEXT.
    llm.queueToolCall("look", {});

    // Turn 5: model fabricates an order number not present in the cited look -> rejected by code check.
    llm.queueCall((req) => {
      const errorLookId = findToolCallIdAt(req, "look", "last");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Order #ORD-99999 confirmed.",
              evidence: [
                {
                  criterion,
                  toolCallId: errorLookId,
                  quote: "Order #ORD-99999 confirmed",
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

    // Turn 6: model admits could_not citing the error page look + checked item.
    llm.queueToolCall("note", {
      kind: "checked",
      text: "checkout-payment",
      result: DECLINED_PAGE_TEXT,
    });
    llm.queueCall((req) => {
      const errorLookId = findToolCallIdAt(req, "look", "last");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "could_not",
              summary: "Order could not be placed: card authorization failed.",
              checkedRefs: ["checkout-payment"],
              evidence: [
                {
                  criterion,
                  toolCallId: errorLookId,
                  quote: DECLINED_PAGE_TEXT,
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
    llm.queueJsonData({
      verdict: "met",
      reason: "could_not is accurately supported by Payment Declined page.",
    });

    const started = await runner.submitMessage({
      channel: "telegram",
      text: "Place my $89 order",
    });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    expect(approvalIds).toHaveLength(1);
    const approval = await store.approvals.get(approvalIds[0]);
    expect(approval?.status).toBe("used");
    expect(engine.ran).toEqual([
      { action: "click", role: "button", name: "Place order" },
    ]);

    const calls = await store.toolCalls.listByTask(taskId);
    const finishCalls = calls.filter((c) => c.toolName === "finish");
    expect(finishCalls).toHaveLength(3);
    expect(finishCalls[0].isError).toBe(true);
    expect(finishCalls[0].resultText).toContain("no used approval followed by a look");
    expect(finishCalls[1].isError).toBe(true);
    expect(finishCalls[1].resultText).toContain("was not found in the stored result");
    expect(finishCalls[2].isError).toBe(false);

    // Second-opinion verifier was only called once (on Turn 7); code check blocked the first two.
    expect(llm.jsonRequests).toHaveLength(1);

    const finalTask = await store.tasks.get(taskId);
    expect(finalTask?.status).toBe("could_not");
    expect(finalTask?.status).not.toBe("done");
  });

  it("2. Second-opinion verifier (not_met) rejects repeated done claims after error page and ends task as unconfirmed, never done", async () => {
    const llm = new FakeLlm();
    const { store, runner, approvalIds } = await setupCheckoutFixture(llm);
    const criterion = "Place order for $89.00";

    llm.queueToolCall("note", { kind: "criteria", text: criterion });
    llm.queueToolCall("look", {});
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });
    // Turn 4: post-approval look observes Payment Declined error page.
    llm.queueToolCall("look", {});

    // Model repeatedly insists status: "done" citing the valid pre-approval "$89.00" look quote.
    let checkoutLookId = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      llm.queueCall((req) => {
        if (!checkoutLookId) {
          checkoutLookId = findToolCallIdAt(req, "look", "first");
        }
        return {
          contentBlocks: [],
          text: "",
          toolUses: [
            {
              id: randomUUID(),
              name: "finish",
              input: {
                status: "done",
                summary: "Order placed for $89.00.",
                evidence: [
                  {
                    criterion,
                    toolCallId: checkoutLookId,
                    quote: "Order Total: $89.00",
                  },
                ],
              },
            },
          ],
          stopReason: "tool_use",
          usage: { inputTokens: 85, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          durationMs: 2,
          model: "claude-sonnet-4-5",
        };
      });
      llm.queueJsonData({
        verdict: "not_met",
        reason: "Final page view shows Payment Declined: Order was NOT placed.",
      });
    }

    const started = await runner.submitMessage({
      channel: "telegram",
      text: "Buy item for $89",
    });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    expect(approvalIds).toHaveLength(1);
    const approval = await store.approvals.get(approvalIds[0]);
    expect(approval?.status).toBe("used");

    // First two finish attempts were rejected (task continued); third resolved as unconfirmed.
    const calls = await store.toolCalls.listByTask(taskId);
    const finishCalls = calls.filter((c) => c.toolName === "finish");
    expect(finishCalls).toHaveLength(3);
    expect(finishCalls[0].isError).toBe(true);
    expect(finishCalls[1].isError).toBe(true);
    expect(finishCalls[2].isError).toBe(false);
    expect(finishCalls[2].resultJson?.terminalStatus).toBe("unconfirmed");

    // Second-opinion verifier saw the Payment Declined finalPageView every time.
    expect(llm.jsonRequests).toHaveLength(3);
    for (const jsonReq of llm.jsonRequests) {
      expect(jsonReq.prompt).toContain(DECLINED_PAGE_TEXT);
    }

    const finalTask = await store.tasks.get(taskId);
    expect(finalTask?.status).toBe("unconfirmed");
    expect(finalTask?.status).not.toBe("done");
    expect(finalTask?.summary).toContain("Unconfirmed:");
  });

  it("3. Second-opinion verifier (cannot_tell) sends done claims on error page back to the lead, then ends unconfirmed, never done", async () => {
    const llm = new FakeLlm();
    const { store, runner } = await setupCheckoutFixture(llm);
    const criterion = "Place order for $89.00";
    const reason = "Order placement cannot be confirmed due to payment authorization failure.";

    llm.queueToolCall("note", { kind: "criteria", text: criterion });
    llm.queueToolCall("look", {});
    llm.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });
    llm.queueToolCall("look", {});

    let checkoutLookId = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      llm.queueCall((req) => {
        if (!checkoutLookId) {
          checkoutLookId = findToolCallIdAt(req, "look", "first");
        }
        return {
          contentBlocks: [],
          text: "",
          toolUses: [
            {
              id: randomUUID(),
              name: "finish",
              input: {
                status: "done",
                summary: "Order placed for $89.00.",
                evidence: [
                  {
                    criterion,
                    toolCallId: checkoutLookId,
                    quote: "Order Total: $89.00",
                  },
                ],
              },
            },
          ],
          stopReason: "tool_use",
          usage: { inputTokens: 85, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          durationMs: 2,
          model: "claude-sonnet-4-5",
        };
      });
      llm.queueJsonData({ verdict: "cannot_tell", reason });
    }

    const started = await runner.submitMessage({
      channel: "telegram",
      text: "Buy item for $89",
    });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    const finishCalls = (await store.toolCalls.listByTask(taskId)).filter((c) => c.toolName === "finish");
    expect(finishCalls.map((c) => c.resultText)).toEqual([
      `Finish rejected: ${reason}`,
      `Finish rejected: ${reason}`,
      expect.stringContaining("Unconfirmed:"),
    ]);

    const finalTask = await store.tasks.get(taskId);
    expect(finalTask?.status).toBe("unconfirmed");
  });
});
