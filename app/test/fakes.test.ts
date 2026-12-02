import { describe, expect, it } from "vitest";
import type { LlmMessage } from "../src/adapters/llm/Llm";
import type { Checkpoint } from "../src/model/types";
import {
  FakeAuth,
  FakeEngine,
  FakeJudge,
  FakeLlm,
  FakeMail,
  FakeStore,
} from "./fakes";

function makeCheckpoint(goal = "Book a flight"): Checkpoint {
  return {
    goal,
    criteria: ["Confirmation visible"],
    checked: [],
    next: "Open flights page",
    inflightStep: null,
    finishRejections: 0,
  };
}

describe("FakeStore", () => {
  it("returns default AppSettings matching 001_core.sql defaults", async () => {
    const store = new FakeStore();
    const settings = await store.settings.get();

    expect(settings).toMatchObject({
      id: 1,
      maxTurns: 120,
      maxConsecutiveFailedTurns: 4,
      fullTurnsKept: 4,
      contextTokenBudget: 24000,
      retrievalTokenBudget: 800,
      conversationIdleHours: 6,
      phoneCallbackThresholdSeconds: 45,
      approvalTimeoutSeconds: 300,
      handoffTimeoutSeconds: 300,
      approvalMaxAttempts: 5,
      memoryEnabled: true,
      retrievalWeights: {
        tagMatch: 2.0,
        goalMatch: 3.0,
        confidence: 1.0,
        recency: 0.5,
        novelty: 0.25,
        priorityRule: 5.0,
        priorityPitfall: 4.0,
        prioritySkill: 3.5,
        prioritySiteFact: 3.0,
        priorityPreference: 2.5,
        priorityEpisode: 1.5,
      },
    });
  });

  it("rolls back all state mutations when a transaction throws", async () => {
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("terminal", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "terminal",
      mode: "ai",
      goal: "Initial goal",
      status: "running",
      checkpoint: makeCheckpoint("Initial goal"),
    });

    await expect(
      store.transaction(async (tx) => {
        await tx.tasks.updateStatus(task.id, "done", { summary: "Finished" });
        await tx.messages.insertIdempotent({
          conversationId: conv.id,
          taskId: task.id,
          channel: "terminal",
          externalId: "msg-1",
          role: "agent",
          content: "Should roll back",
        });
        throw new Error("Simulated crash mid-transaction");
      })
    ).rejects.toThrow("Simulated crash mid-transaction");

    const persistedTask = await store.tasks.get(task.id);
    expect(persistedTask?.status).toBe("running");
    expect(persistedTask?.summary).toBeNull();
    expect(await store.messages.listByTask(task.id)).toEqual([]);
  });

  it("deduplicates messages on (channel, externalId) while allowing null externalId", async () => {
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("telegram", 6);

    const first = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: "tg-42",
      role: "owner",
      content: "Find flights",
    });
    const duplicate = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: "tg-42",
      role: "owner",
      content: "Find flights",
    });
    const differentChannel = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "terminal",
      externalId: "tg-42",
      role: "owner",
      content: "Find flights",
    });
    const nullId1 = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: null,
      role: "agent",
      content: "Working on it",
    });
    const nullId2 = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: null,
      role: "agent",
      content: "Still working",
    });

    expect(first.inserted).toBe(true);
    expect(duplicate.inserted).toBe(false);
    expect(duplicate.message.id).toBe(first.message.id);
    expect(differentChannel.inserted).toBe(true);
    expect(nullId1.inserted).toBe(true);
    expect(nullId2.inserted).toBe(true);
    expect(await store.messages.listByConversation(conv.id)).toHaveLength(4);
  });

  it("enforces single-use consumeApproved and locks after max failed attempts", async () => {
    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "panel",
      mode: "ai",
      goal: "Pay invoice",
      status: "waiting_approval",
      checkpoint: makeCheckpoint("Pay invoice"),
    });

    const approval = await store.approvals.create({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Pay Now" },
      site: "shop.test",
      summary: "Pay $42.00",
      tokenHash: "hash-1",
      expiresAt: new Date(Date.now() + 60_000),
    });

    // Cannot consume while still pending
    expect(await store.approvals.consumeApproved(approval.id)).toBeNull();

    const approved = await store.approvals.approve(approval.id);
    expect(approved?.status).toBe("approved");

    // First consumption succeeds and transitions to used
    const consumed = await store.approvals.consumeApproved(approval.id);
    expect(consumed?.status).toBe("used");
    expect(consumed?.usedAt).not.toBeNull();

    // Second consumption returns null
    expect(await store.approvals.consumeApproved(approval.id)).toBeNull();

    // Separate approval locking at maxAttempts
    const approval2 = await store.approvals.create({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Confirm" },
      site: "shop.test",
      summary: "Pay $10.00",
      tokenHash: "hash-2",
      expiresAt: new Date(Date.now() + 60_000),
    });

    const a1 = await store.approvals.incrementFailedAttempts(approval2.id, 2);
    expect(a1?.status).toBe("pending");
    const a2 = await store.approvals.incrementFailedAttempts(approval2.id, 2);
    expect(a2?.status).toBe("locked");
  });

  it("claims due outbox rows ordered by createdAt and tracks knowledge history & rollback", async () => {
    const store = new FakeStore();
    const t0 = new Date("2026-12-01T10:00:00.000Z");
    const t1 = new Date("2026-12-01T10:01:00.000Z");
    const t2 = new Date("2026-12-01T10:05:00.000Z");

    const row1 = await store.outbox.enqueue({
      channel: "telegram",
      kind: "task_reply",
      payload: { text: "first" },
      nextAttemptAt: t0,
    });
    await store.outbox.enqueue({
      channel: "telegram",
      kind: "task_reply",
      payload: { text: "future" },
      nextAttemptAt: t2,
    });
    const row2 = await store.outbox.enqueue({
      channel: "telegram",
      kind: "task_reply",
      payload: { text: "second" },
      nextAttemptAt: t1,
    });

    const due = await store.outbox.claimPending(10, t1);
    expect(due.map((r) => r.id)).toEqual([row1.id, row2.id]);

    // Knowledge create -> update -> rollback
    const entry = await store.knowledge.create({
      type: "pitfall",
      text: "Dismiss cookie banner before clicking search",
      site: "flights.test",
      proposedBy: "learner",
      reason: "initial learning",
    });
    await store.knowledge.update(
      entry.id,
      { text: "Bad rewording" },
      "bad edit",
      "learner"
    );

    const history = await store.knowledge.getHistory(entry.id);
    expect(history).toHaveLength(2);
    expect(history.map((h) => h.action)).toEqual(["create", "update"]);

    const rolledBack = await store.knowledge.rollback(history[1].id, "revert bad edit");
    expect(rolledBack?.text).toBe("Dismiss cookie banner before clicking search");
    expect((await store.knowledge.getHistory(entry.id)).map((h) => h.action)).toEqual([
      "create",
      "update",
      "rollback",
    ]);
  });

  it("searches episodes and skills case-insensitively and supports restart state cloning", async () => {
    const store1 = new FakeStore();
    const conv = await store1.conversations.getOrCreateActive("terminal", 6);
    await store1.episodes.create({
      kind: "task",
      conversationId: conv.id,
      channel: "terminal",
      goal: "Book Austin to NYC flight",
      sites: ["flights.test"],
      summary: "Booked nonstop flight for $320",
    });
    await store1.skills.create({
      name: "Search Flights",
      goalPattern: "Search flights on flights.test",
      site: "flights.test",
      parameters: [{ name: "destination", description: "Arrival city" }],
      steps: [{ pathPattern: "/flights", step: { action: "click", role: "button", name: "Search" } }],
    });

    const epHits = await store1.episodes.search("NONSTOP austin", "task");
    expect(epHits).toHaveLength(1);
    const skillHits = await store1.skills.search("flights", "FLIGHTS.TEST");
    expect(skillHits).toHaveLength(1);

    // Simulate process restart via snapshotState / restoreState
    const saved = store1.snapshotState();
    const store2 = new FakeStore();
    store2.restoreState(saved);
    expect(await store2.episodes.listRecent(10)).toHaveLength(1);
    expect(await store2.skills.listActive()).toHaveLength(1);
  });
});

describe("FakeEngine", () => {
  it("supports navigation, transitions, query-filtered snapshots, and screenshot options", async () => {
    const engine = new FakeEngine({
      initialUrl: "http://127.0.0.1:4100/flights",
      pages: {
        "/flights": {
          title: "Flight Search",
          pageText: "Search nonstop flights",
          elements: [
            { ref: "e1", role: "textbox", name: "Origin" },
            { ref: "e2", role: "textbox", name: "Destination" },
            { ref: "e3", role: "button", name: "Search Flights" },
          ],
        },
        "/flights/results": {
          title: "Flight Results",
          pageText: "Nonstop AA101 $299",
          elements: [
            { ref: "r1", role: "button", name: "Select AA101" },
            { ref: "r2", role: "button", name: "Filter Nonstop" },
          ],
        },
      },
      transitions: {
        "/flights|button|Search Flights": "/flights/results",
      },
    });

    await engine.start();
    expect(engine.started).toBe(true);

    const filtered = await engine.snapshot({ query: "origin", includeScreenshot: true });
    expect(filtered.title).toBe("Flight Search");
    expect(filtered.elements).toEqual([{ ref: "e1", role: "textbox", name: "Origin" }]);
    expect(filtered.screenshotBase64).toBeTruthy();

    const outcomes = await engine.act([
      { action: "fill", role: "textbox", name: "Destination", value: "NYC" },
      { action: "click", role: "button", name: "Search Flights" },
    ]);

    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(engine.ran).toHaveLength(2);
    expect(await engine.url()).toBe("http://127.0.0.1:4100/flights/results");

    const resultsSnap = await engine.snapshot();
    expect(resultsSnap.elements).toHaveLength(2);

    await engine.goBack();
    expect(await engine.url()).toBe("http://127.0.0.1:4100/flights");

    await engine.mouseClick(10, 20);
    await engine.mouseWheel(120);
    await engine.insertText("hello");
    await engine.pressKey("Enter");
    await engine.reload();
    expect(engine.mouseClicks).toEqual([{ x: 10, y: 20 }]);
    expect(engine.mouseWheels).toEqual([120]);
    expect(engine.insertedTexts).toEqual(["hello"]);
    expect(engine.pressedKeys).toEqual(["Enter"]);
    expect(engine.reloadCount).toBe(1);
    expect(await engine.viewport()).toEqual({ width: 1280, height: 800 });
    expect(Buffer.isBuffer(await engine.screenshotBuffer())).toBe(true);
  });
});

describe("FakeLlm", () => {
  it("serves scripted call and JSON responses and records cloned requests", async () => {
    const llm = new FakeLlm();
    llm
      .queueToolCall("look", { query: "checkout" })
      .queueJsonData({ verdict: "met", reason: "Confirmation visible" });

    const messages: LlmMessage[] = [
      { role: "user", content: [{ type: "text", text: "Check page" }] },
    ];
    const callRes = await llm.call({
      systemBlocks: [{ text: "System rules", cache: true }],
      tools: [
        {
          name: "look",
          description: "Inspect page",
          inputSchema: { type: "object" },
          cache: true,
        },
      ],
      messages,
      effort: "low",
    });

    // Mutate caller's array afterwards to prove request recording is cloned
    messages.push({ role: "assistant", content: [{ type: "text", text: "mutated" }] });

    expect(callRes.toolUses).toHaveLength(1);
    expect(callRes.toolUses[0].name).toBe("look");
    expect(llm.callRequests).toHaveLength(1);
    expect(llm.callRequests[0].systemBlocks[0].cache).toBe(true);
    expect(llm.callRequests[0].messages).toHaveLength(1);

    const jsonRes = await llm.completeJson<{ verdict: string; reason: string }>({
      system: "Verify completion",
      prompt: "Evidence...",
      schemaName: "completion_verdict",
      schema: { type: "object" },
    });

    expect(jsonRes.data).toEqual({ verdict: "met", reason: "Confirmation visible" });
    expect(llm.jsonRequests).toHaveLength(1);
    expect(llm.jsonRequests[0].schemaName).toBe("completion_verdict");

    await expect(
      llm.call({ systemBlocks: [], tools: [], messages: [] })
    ).rejects.toThrow(/no scripted call response queued/);
  });
});

describe("FakeMail, FakeJudge, and FakeAuth", () => {
  it("records mail, evaluates judge rules, and validates single-use full approvals", async () => {
    const mail = new FakeMail();
    await mail.sendCode("owner@example.com", "123456", "Pay $50");
    expect(mail.sent).toEqual([
      { to: "owner@example.com", code: "123456", summary: "Pay $50" },
    ]);

    const judge = new FakeJudge();
    expect(
      await judge.classifyPageType({
        url: "http://shop.test/checkout",
        title: "Checkout",
        elements: [],
      })
    ).toBe("checkout");
    expect(
      await judge.doesStepPay(
        { action: "click", role: "button", name: "Place Order" },
        { url: "http://shop.test/checkout", title: "Checkout", elements: [] }
      )
    ).toBe(true);

    const store = new FakeStore();
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "panel",
      mode: "ai",
      goal: "Checkout",
      status: "waiting_approval",
      checkpoint: makeCheckpoint("Checkout"),
    });

    const auth = new FakeAuth({
      store,
      initialPasscode: "424242",
      initialTotpCode: "112233",
    });
    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Place Order" },
      site: "shop.test",
      summary: "Place Order ($50)",
    });

    expect((await auth.verifyApprovalPageToken(rawToken))?.id).toBe(approval.id);

    const bad = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "wrong",
      secondFactorCode: "112233",
    });
    expect(bad.ok).toBe(false);

    const ok = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "424242",
      secondFactorCode: "112233",
    });
    expect(ok).toEqual({ ok: true, status: "approved" });

    const consumed = await auth.consumeApprovalForExecution(approval.id);
    expect(consumed?.status).toBe("used");
    expect(await auth.consumeApprovalForExecution(approval.id)).toBeNull();
  });
});
