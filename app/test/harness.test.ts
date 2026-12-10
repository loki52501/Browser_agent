import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { AuthServiceImpl } from "../src/auth/service";
import { createPanelRouter } from "../src/channels/panel/server";
import { Harnesses, type Harness, type HarnessKind } from "../src/harness";
import type { UserId } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { createPgStores, ownerUserId, type PgStores } from "../src/model/store/pgStore";
import type { Channel, TaskEvent } from "../src/model/types";
import { createMonitor } from "../src/monitor";
import { HandoffManager } from "../src/runner/handoff";
import { OutboxWorker, type OutboxSender } from "../src/runner/outbox";
import type { TaskQueue } from "../src/runner/taskQueue";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm } from "./fakes";
import { freshSchema, pgAvailable, pgTestUrl } from "./pgTestDb";

const SHOP = "http://127.0.0.1:4100";
const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function lastToolCallId(req: LlmCallRequest, name: string): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    for (const b of req.messages[i].content) if (b.type === "tool_use" && b.name === name) return b.id;
  }
  throw new Error(`no ${name} call`);
}

/** Asks a question, then on the answer looks and finishes with cited evidence; the checker agrees. */
function askThenFinish(llm: FakeLlm, color: string): void {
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
        input: { status: "done", summary: `Picked ${color}.`, evidence: [{ criterion: "Confirm chosen color", toolCallId: lastToolCallId(req, "look"), quote: `${color} Jersey` }] },
      },
    ],
    stopReason: "tool_use",
    usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "claude-opus-5-5",
  }));
  llm.queueJsonData({ verdict: "met", reason: "ok" });
}

async function until(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!pgAvailable)("one harness per user, one task slot for all", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let stores: PgStores;
  let ownerId: UserId;
  let memberId: UserId;
  const llms = new Map<UserId, FakeLlm>();
  let monitor: ReturnType<typeof createMonitor>;
  let harnesses: Harnesses;
  const events: Array<{ event: TaskEvent; userId: UserId }> = [];

  const build = async (userId: UserId, kind: HarnessKind, queue: TaskQueue): Promise<Harness> => {
    const store = stores.forUser(userId);
    const channels: ReadonlySet<Channel> | "all" = kind === "owner" ? "all" : new Set<Channel>(["panel", "telegram", "phone"]);
    const auth = new AuthServiceImpl({ store, encryptionKey: KEY });
    const engine = new FakeEngine({ initialUrl: `${SHOP}/`, pages: { "/": { title: "Shop", elements: [], pageText: "Blue Jersey $40. Red Jersey $40." } } });
    const runner = new TaskRunner({
      store,
      queue,
      channels: channels === "all" ? undefined : channels,
      engine,
      llm: llms.get(userId)!,
      shopUrl: SHOP,
      allowRealWeb: false,
      auth,
      telemetry: monitor.telemetry.forUser(userId),
      telegramConfigured: async () => (await new AccountsStore(stores.allPool).reachOf(userId)).telegramChatId !== null,
    });
    const phone = { caller: { kind: "user" as const, runner }, liveControlUrl: () => undefined };
    return { userId, kind, store, runner, auth, handoffs: new HandoffManager(store, 600), engine, screenshotDir: "", channels, phone, close: async () => undefined };
  };

  beforeAll(async () => {
    db = await freshSchema("harness");
    await runMigrations(db.pool);
    ownerId = await ownerUserId(db.pool);
    const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO users (username, role, status) VALUES ('mia', 'member', 'invited') RETURNING id`);
    memberId = rows[0].id as UserId;
    stores = createPgStores({ connectionString: pgTestUrl, options: `-c search_path=${db.schema},public` });
    monitor = createMonitor({ env: { MONITOR: "on" }, store: stores.all, codeVersion: "test" });
    llms.set(ownerId, new FakeLlm());
    llms.set(memberId, new FakeLlm());
    harnesses = new Harnesses({ all: stores.all, ownerId, build });
    harnesses.onEvent((event, userId) => events.push({ event, userId }));
  });

  afterAll(async () => {
    await monitor?.stop();
    await harnesses?.close();
    await stores?.close();
    await db?.drop();
  });

  it("queues a second user's task behind the first, starts it in its own harness when the slot frees, and tags each with its user", async () => {
    const owner = await harnesses.owner();
    const member = await harnesses.for(memberId);
    askThenFinish(llms.get(ownerId)!, "Blue");
    askThenFinish(llms.get(memberId)!, "Red");

    const first = await owner.runner.submitMessage({ channel: "panel", text: "Pick a jersey" });
    expect(first.action).toBe("started_task");
    await until(async () => (await owner.runner.status()).status === "waiting_user");

    const second = await member.runner.submitMessage({ channel: "panel", text: "Pick a jersey" });
    expect(second.action).toBe("queued_task");
    const ownerTask = (first as { taskId: string }).taskId;
    const memberTask = (second as { taskId: string }).taskId;

    // Each sees only their own: the member's status is not the owner's question.
    expect((await member.runner.status()).pendingQuestion).toBeNull();
    expect(await member.store.tasks.get(ownerTask)).toBeNull();
    expect(await owner.store.tasks.get(memberTask)).toBeNull();
    // The member cannot answer the owner's question by naming its task.
    expect(await member.runner.answerQuestion(ownerTask, "Red")).toBe(false);

    expect((await owner.runner.submitMessage({ channel: "panel", text: "Blue" })).action).toBe("answered_question");
    await owner.runner.waitForIdle();
    await until(async () => (await stores.all.tasks.get(memberTask))?.status === "waiting_user");
    expect((await member.runner.submitMessage({ channel: "panel", text: "Red" })).action).toBe("answered_question");
    await member.runner.waitForIdle();

    expect(await stores.all.tasks.get(ownerTask)).toMatchObject({ status: "done", userId: ownerId });
    expect(await stores.all.tasks.get(memberTask)).toMatchObject({ status: "done", userId: memberId });
    const startedBy = events.filter((e) => e.event.type === "task-started").map((e) => [e.event.taskId, e.userId]);
    expect(startedBy).toEqual([
      [ownerTask, ownerId],
      [memberTask, memberId],
    ]);
  });

  it("lets a user decide only their own approvals, and finds a page token's harness through its task", async () => {
    const owner = await harnesses.owner();
    const member = await harnesses.for(memberId);
    const task = await owner.store.tasks.create({ conversationId: (await owner.store.conversations.getOrCreateActive("panel", 6)).id, channel: "panel", mode: "ai", goal: "Buy", status: "waiting_approval", checkpoint: { goal: "Buy", criteria: [], checked: [], next: null } as never });
    const { approval, rawToken } = await owner.auth.createApprovalRequest({ taskId: task.id, level: "one_tap", step: { action: "click", role: "button", name: "Pay" } as never, site: "shop", summary: "Pay $40" });

    expect(await member.runner.resolveOneTapApproval(approval.id, "approve")).toBe(false);
    expect((await owner.store.approvals.get(approval.id))?.status).toBe("pending");
    expect(await member.auth.verifyApprovalPageToken(rawToken)).toBeNull();
    expect((await harnesses.forApprovalToken(rawToken))?.userId).toBe(ownerId);
    expect(await harnesses.forApprovalToken("not-a-token")).toBeNull();
    await owner.store.tasks.finish(task.id, "cancelled", "test over");
  });

  it("hands each delivery to its sender for the row's own user, and keeps the owner's terminal from members", async () => {
    const member = await harnesses.for(memberId);
    const owner = await harnesses.owner();
    const conv = await member.store.conversations.getOrCreateActive("panel", 6);
    const ownerConv = await owner.store.conversations.getOrCreateActive("panel", 6);
    await member.store.outbox.enqueue({ conversationId: conv.id, channel: "telegram", kind: "text", payload: { text: "to member telegram" } });
    await member.store.outbox.enqueue({ conversationId: conv.id, channel: "terminal", kind: "text", payload: { text: "to member terminal" }, maxAttempts: 1 });
    await owner.store.outbox.enqueue({ conversationId: ownerConv.id, channel: "telegram", kind: "text", payload: { text: "to owner telegram" } });
    const sent: Array<{ channel: Channel; userId: UserId; text: string }> = [];
    const sender = (channel: Channel): OutboxSender => ({
      channel,
      isConfigured: () => true,
      sendText: async (text, opts) => void sent.push({ channel, userId: opts.userId, text }),
    });
    const worker = new OutboxWorker({
      store: stores.all,
      userOf: async (userId) => {
        const h = await harnesses.for(userId);
        return { channels: h.channels, store: h.store };
      },
    });
    worker.registerSender(sender("telegram"));
    worker.registerSender(sender("terminal"));
    await worker.dispatchOnce();
    expect(sent.filter((m) => m.text.startsWith("to ")).sort((a, b) => a.text.localeCompare(b.text))).toEqual([
      { channel: "telegram", userId: memberId, text: "to member telegram" },
      { channel: "telegram", userId: ownerId, text: "to owner telegram" },
    ]);

    // Telegram reaches a user only once they linked a chat.
    const llm = llms.get(memberId)!;
    llm.queueToolCall("send_message", { channel: "telegram", text: "ping me" });
    const res = await member.runner.submitMessage({ channel: "panel", text: "Ping me" });
    await member.runner.waitForIdle();
    const calls = await member.store.toolCalls.listByTask((res as { taskId: string }).taskId);
    const send = calls.find((c) => c.toolName === "send_message");
    expect(send?.isError).toBe(true);
    expect(send?.resultText).toContain("Telegram does not reach this user");
    const telegramRows = (await member.store.outbox.listByTask((res as { taskId: string }).taskId)).filter((r) => r.channel === "telegram");
    expect(telegramRows).toEqual([]);
  });

  it("serves each signed-in user their own panel state and event stream", async () => {
    const app = express();
    app.use((req, res, next) => {
      res.locals.user = req.get("x-user");
      next();
    });
    app.use("/", harnesses.perUser((res) => res.locals.user as UserId, (h) => createPanelRouter(h.runner)));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const member = await harnesses.for(memberId);
      // Builds both panels (they buffer events from their first request on), then runs a member task.
      for (const user of [ownerId, memberId]) await fetch(`${base}/state`, { headers: { "x-user": user } });
      llms.get(memberId)!.queueToolCall("send_message", { channel: "panel", text: "hello" });
      const res = await member.runner.submitMessage({ channel: "panel", text: "Say hello" });
      await member.runner.waitForIdle();
      const memberTask = (res as { taskId: string }).taskId;
      const stateOf = async (user: UserId) => JSON.stringify(await (await fetch(`${base}/state`, { headers: { "x-user": user } })).json());
      expect(await stateOf(memberId)).toContain(memberTask);
      expect(await stateOf(ownerId)).not.toContain(memberTask);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("records each user's spans as theirs, and a member's monitor shows only their runs", async () => {
    await monitor.flush();
    const owners = await stores.all.tasks.listByConversation((await (await harnesses.owner()).store.conversations.getOrCreateActive("panel", 6)).id);
    const ownerTask = owners.find((t) => t.goal === "Pick a jersey")!.id;
    const memberTasks = (await stores.forUser(memberId).tasks.listRecoverable()).length;
    expect(memberTasks).toBe(0);
    const { rows } = await db.pool.query<{ trace_id: string; users: string[] }>(
      `SELECT trace_id, array_agg(DISTINCT user_id::text) AS users FROM trace_spans WHERE trace_id = $1 GROUP BY trace_id`,
      [ownerTask],
    );
    expect(rows[0].users).toEqual([ownerId]);
    const { rows: memberRows } = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM trace_spans WHERE user_id = $1`, [memberId]);
    expect(memberRows[0].n).toBeGreaterThan(0);

    const member = await harnesses.for(memberId);
    const app = express();
    app.use("/admin", monitor.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: null }));
    app.use("/member", monitor.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: null, user: { id: memberId, store: member.store } }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const traces = async (who: string) =>
        ((await (await fetch(`${base}/${who}/traces?from=0&to=${Date.now() + 60_000}&limit=500`)).json()) as { items: Array<{ traceId: string }> }).items.map((t) => t.traceId);
      expect(await traces("admin")).toContain(ownerTask);
      const mine = await traces("member");
      expect(mine.length).toBeGreaterThan(0);
      expect(mine).not.toContain(ownerTask);
      const peek = await fetch(`${base}/member/traces/${ownerTask}`);
      const body = (await peek.json()) as { spans?: unknown[] };
      expect(peek.status === 404 || (body.spans ?? []).length === 0).toBe(true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
