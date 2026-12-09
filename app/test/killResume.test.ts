import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { Readable } from "node:stream";
import type { Router } from "express";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmCallRequest } from "../src/adapters/llm/Llm";
import { createApprovalRouter } from "../src/auth/approvalPage";
import { generateTotpCode } from "../src/auth/crypto";
import { AuthServiceImpl } from "../src/auth/service";
import { runMigrations } from "../src/model/store/migrator";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { TaskEvent } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { HandoffManager } from "../src/runner/handoff";
import { OutboxWorker, type OutboxApprovalPrompt, type OutboxHandoffPrompt, type OutboxSender } from "../src/runner/outbox";
import { createPortalRouter } from "../src/runner/portal/router";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

const TEST_ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000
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

function findLastToolResultText(req: LlmCallRequest, toolCallId: string): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i];
    if (msg.role !== "user") continue;
    for (const block of msg.content) {
      if (block.type === "tool_result" && block.toolUseId === toolCallId) {
        return typeof block.content === "string"
          ? block.content
          : JSON.stringify(block.content);
      }
    }
  }
  throw new Error(`No tool_result found for "${toolCallId}"`);
}

interface MockRouterResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function invokeRouter(
  router: Router,
  opts: {
    method: "GET" | "POST";
    url: string;
    headers?: Record<string, string>;
    jsonBody?: unknown;
  }
): Promise<MockRouterResponse> {
  const payload =
    opts.jsonBody !== undefined ? JSON.stringify(opts.jsonBody) : undefined;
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

  req.url = opts.url;
  req.originalUrl = opts.url;
  req.method = opts.method;
  req.headers = {
    ...(payload !== undefined
      ? {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        }
      : {}),
    ...Object.fromEntries(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    ),
  };

  return new Promise<MockRouterResponse>((resolve, reject) => {
    const headers: Record<string, string> = {};
    let settled = false;

    const finish = (statusCode: number, body: unknown) => {
      if (settled) return;
      settled = true;
      resolve({ status: statusCode, headers, body });
    };

    const res = new EventEmitter() as EventEmitter & {
      statusCode: number;
      locals: Record<string, unknown>;
      headersSent: boolean;
      status(code: number): typeof res;
      setHeader(name: string, val: string | string[]): typeof res;
      set(name: string | Record<string, string>, val?: string): typeof res;
      header(name: string | Record<string, string>, val?: string): typeof res;
      getHeader(name: string): string | undefined;
      removeHeader(name: string): void;
      type(ct: string): typeof res;
      contentType(ct: string): typeof res;
      json(body: unknown): typeof res;
      send(body: unknown): typeof res;
      sendFile(filePath: string): typeof res;
      end(chunk?: unknown): typeof res;
    };

    res.statusCode = 200;
    res.locals = {};
    res.headersSent = false;
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.setHeader = (name: string, val: string | string[]) => {
      headers[name.toLowerCase()] = Array.isArray(val) ? val.join(", ") : String(val);
      return res;
    };
    res.set = (name: string | Record<string, string>, val?: string) => {
      if (typeof name === "string") {
        if (val !== undefined) res.setHeader(name, val);
      } else {
        for (const [k, v] of Object.entries(name)) {
          res.setHeader(k, v);
        }
      }
      return res;
    };
    res.header = res.set;
    res.getHeader = (name: string) => headers[name.toLowerCase()];
    res.removeHeader = (name: string) => {
      delete headers[name.toLowerCase()];
    };
    res.type = (ct: string) => res.setHeader("content-type", ct);
    res.contentType = res.type;
    res.json = (body: unknown) => {
      if (!headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
      res.headersSent = true;
      finish(res.statusCode, body);
      return res;
    };
    res.send = (body: unknown) => {
      res.headersSent = true;
      finish(res.statusCode, body);
      return res;
    };
    res.sendFile = (filePath: string) => {
      res.headersSent = true;
      finish(res.statusCode, fs.readFileSync(filePath, "utf8"));
      return res;
    };
    res.end = (chunk?: unknown) => {
      res.headersSent = true;
      finish(res.statusCode, chunk);
      return res;
    };

    router(req as unknown as Parameters<Router>[0], res as unknown as Parameters<Router>[1], (err?: unknown) => {
      if (err) reject(err);
      else if (!settled) reject(new Error(`Route not handled: ${opts.method} ${opts.url}`));
    });
  });
}

class RecordingSender implements OutboxSender {
  public readonly channel = "telegram" as const;
  public readonly texts: Array<{ text: string; taskId?: string; kind?: string }> = [];
  public readonly approvals: OutboxApprovalPrompt[] = [];
  public readonly handoffs: OutboxHandoffPrompt[] = [];

  isConfigured(): boolean {
    return true;
  }

  async sendText(
    text: string,
    opts?: { taskId?: string; kind?: string }
  ): Promise<void> {
    this.texts.push({ text, taskId: opts?.taskId, kind: opts?.kind });
  }

  async sendApprovalRequest(prompt: OutboxApprovalPrompt): Promise<void> {
    this.approvals.push(prompt);
  }

  async sendHandoffRequest(prompt: OutboxHandoffPrompt): Promise<void> {
    this.handoffs.push(prompt);
  }
}

/**
 * Wraps a `Store` (such as `PgStore`) so calling `kill()` freezes any further
 * database access from an orphaned `TaskRunner` without mutating the database.
 */
function createKillableStore(inner: Store): { store: Store; kill: () => void } {
  let killed = false;
  const never = () => new Promise<never>(() => undefined);

  const wrapNamespace = <T extends object>(ns: T): T =>
    new Proxy(ns, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== "function") return val;
        return (...args: unknown[]) => {
          if (killed) return never();
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Store) => Promise<T>): Promise<T> => {
          if (killed) return never();
          return target.transaction(fn);
        };
      }
      if (prop === "close") {
        return () => target.close?.();
      }
      const val = Reflect.get(target, prop, receiver);
      if (val && typeof val === "object") {
        return wrapNamespace(val);
      }
      return val;
    },
  });

  return {
    store,
    kill: () => {
      killed = true;
    },
  };
}

describe("§11 End-to-end kill-and-resume at every waiting point", () => {
  it("1. Mid-step crash converts inflightStep to outcome_unknown, never re-runs it, takes fresh look, and completes", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    let crashedStore: FakeStore | null = null;

    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/cart`,
      pages: {
        "/cart": {
          title: "Cart",
          elements: [{ ref: "b1", role: "button", name: "Continue to Shipping" }],
          pageText: "Cart total: $42.00",
        },
      },
      stepHandler: async (step) => {
        if (step.action === "click" && step.name === "Continue to Shipping") {
          crashedStore = store1.clone();
          throw new Error("Simulated SIGKILL mid-step");
        }
        return { step, ok: true, status: "ok", ms: 1 };
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Reach shipping page" });
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Continue to Shipping" }],
    });

    const gate1 = new DeterministicGate({ shopUrl });
    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: gate1,
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Proceed to shipping",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(() => crashedStore !== null);
    await runner1.waitForIdle();

    const store2 = crashedStore!;
    const midCrashTask = await store2.tasks.get(taskId);
    expect(midCrashTask?.status).toBe("running");
    expect(midCrashTask?.checkpoint.inflightStep).not.toBeNull();

    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/shipping`,
      pages: {
        "/shipping": {
          title: "Shipping",
          elements: [],
          pageText: "Shipping Address: 123 Main St",
        },
      },
    });
    const llm2 = new FakeLlm();
    llm2.queueCall((req) => {
      const serialized = JSON.stringify(req.messages);
      expect(serialized).toContain("outcome unknown");
      expect(serialized).toContain("Shipping Address: 123 Main St");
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
              summary: "Shipping page confirmed.",
              evidence: [
                {
                  criterion: "Reach shipping page",
                  toolCallId: lookId,
                  quote: "Shipping Address: 123 Main St",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 90, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 3,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueJsonData({ verdict: "met", reason: "Fresh look confirmed shipping page." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    await runner2.resumePending();
    await runner2.waitForIdle();

    expect(engine2.ran).toEqual([]);

    const calls = await store2.toolCalls.listByTask(taskId);
    const unknownCall = calls.find((c) => c.resultJson?.status === "outcome_unknown");
    expect(unknownCall).toBeDefined();
    expect(unknownCall?.isError).toBe(true);

    const freshLook = calls.find(
      (c) => c.toolName === "observe" && c.resultJson?.isRecoveryLook === true
    );
    expect(freshLook).toBeDefined();

    const finalTask = await store2.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");
    expect(finalTask?.checkpoint.inflightStep).toBeNull();
  });

  it("2. Killed while waiting_approval: original approvalUrl authenticates on /approve/:id, passcode+TOTP executes step once, task finishes done", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const auth1 = new AuthServiceImpl({
      store: store1,
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    await auth1.setPasscode("9482");
    const totp = await auth1.setupTotp("owner@example.com", "AgentTest");

    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": {
          title: "Checkout",
          elements: [{ ref: "b1", role: "button", name: "Place order" }],
          pageText: "Order Total: $89.00",
        },
      },
      transitions: {
        "/checkout|button|Place order": "/order-placed",
      },
      // The order total sits in the button's own section, so the summary may quote it.
      targetFacts: {
        "Place order": {
          kind: "post_submit",
          href: null,
          formMethod: "post",
          region: "main",
          matchedName: true,
          containerText: "Order Total: $89.00 Place order",
        },
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Place the order for $89.00" });
    llm1.queueToolCall("look", {});
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      auth: auth1,
      getApprovalBaseUrl: () => "http://127.0.0.1:4200",
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Complete my $89 order",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => {
      const t = await store1.tasks.get(taskId);
      return t?.status === "waiting_approval";
    });

    const sender1 = new RecordingSender();
    const outbox1 = new OutboxWorker({ store: store1 });
    outbox1.registerSender(sender1);
    await outbox1.dispatchOnce();

    expect(sender1.approvals).toHaveLength(1);
    const originalApprovalUrl = sender1.approvals[0].approvalUrl!;
    const approvalId = sender1.approvals[0].approvalId;
    expect(originalApprovalUrl).toContain(`/approve/${approvalId}?token=`);
    expect(engine1.ran).toEqual([]);

    // Snapshot DB state at crash and dispose runner1.
    const store2 = store1.clone();
    await runner1.cancelActive();
    await runner1.waitForIdle();

    // Restart process with new AuthServiceImpl, DeterministicGate, Express approval router, and TaskRunner.
    const auth2 = new AuthServiceImpl({
      store: store2,
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": {
          title: "Checkout",
          elements: [{ ref: "b1", role: "button", name: "Place order" }],
          pageText: "Order Total: $89.00",
        },
        "/order-placed": {
          title: "Order Placed",
          elements: [],
          pageText: "Order #ORD-8901 confirmed for $89.00",
        },
      },
      transitions: {
        "/checkout|button|Place order": "/order-placed",
      },
    });

    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Order #ORD-8901 placed for $89.00.",
              evidence: [
                {
                  criterion: "Place the order for $89.00",
                  toolCallId: lookId,
                  quote: "Order #ORD-8901 confirmed for $89.00",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 3,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueJsonData({ verdict: "met", reason: "Order #ORD-8901 confirmed." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      auth: auth2,
    });

    const approvalRouter = createApprovalRouter({ forToken: async () => ({ auth: auth2, store: store2 }) });

    await runner2.resumePending();

    const parsedOriginal = new URL(originalApprovalUrl);
    const token = parsedOriginal.searchParams.get("token")!;
    const relativePath = parsedOriginal.pathname.replace(/^\/approve/, "") + parsedOriginal.search;

    // Original approvalUrl still authenticates after restart.
    const pageRes = await invokeRouter(approvalRouter, {
      method: "GET",
      url: relativePath,
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers["cache-control"]).toBe("no-store");
    expect(String(pageRes.body)).toContain("$89.00");

    const statusRes = await invokeRouter(approvalRouter, {
      method: "GET",
      url: `/${approvalId}/status?token=${encodeURIComponent(token)}`,
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      approvalId,
      status: "pending",
    });

    // Owner submits passcode + TOTP via POST /:id/decision.
    const totpCode = generateTotpCode(totp.secretBase32);
    const decisionRes = await invokeRouter(approvalRouter, {
      method: "POST",
      url: `/${approvalId}/decision?token=${encodeURIComponent(token)}`,
      jsonBody: {
        decision: "approve",
        passcode: "9482",
        secondFactorCode: totpCode,
      },
    });
    expect(decisionRes.status).toBe(200);
    expect(decisionRes.body).toEqual({ ok: true, status: "approved" });

    await runner2.waitForIdle();

    // Step executed exactly once and approval cannot be re-executed/reused.
    expect(engine2.ran).toEqual([
      { action: "click", role: "button", name: "Place order" },
    ]);
    expect(await auth2.consumeApprovalForExecution(approvalId)).toBeNull();

    const replayDecisionRes = await invokeRouter(approvalRouter, {
      method: "POST",
      url: `/${approvalId}/decision?token=${encodeURIComponent(token)}`,
      jsonBody: {
        decision: "approve",
        passcode: "9482",
        secondFactorCode: generateTotpCode(totp.secretBase32),
      },
    });
    expect(replayDecisionRes.status).toBe(409);

    const finalApproval = await store2.approvals.get(approvalId);
    expect(finalApproval?.status).toBe("used");

    const finalTask = await store2.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");
  });

  it("3. Killed while waiting_handoff: original portalUrl token authenticates on /portal, POST /resume wakes task, fresh look runs, task finishes done", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/signin`,
      pages: {
        "/signin": {
          title: "Sign In",
          elements: [{ ref: "t1", role: "textbox", name: "Password" }],
          pageText: "Please sign in to continue",
        },
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Reach signed-in dashboard" });
    llm1.queueToolCall("hand_off", { reason: "Owner needs to sign in" });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      getPortalBaseUrl: () => "http://127.0.0.1:4300",
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Check my account dashboard",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => {
      const t = await store1.tasks.get(taskId);
      return t?.status === "waiting_handoff";
    });

    const sender1 = new RecordingSender();
    const outbox1 = new OutboxWorker({ store: store1 });
    outbox1.registerSender(sender1);
    await outbox1.dispatchOnce();

    expect(sender1.handoffs).toHaveLength(1);
    const originalPortalUrl = sender1.handoffs[0].portalUrl;
    const rawToken = decodeURIComponent(originalPortalUrl.split("/portal/")[1]);
    expect(rawToken.length).toBeGreaterThan(10);

    const store2 = store1.clone();
    await runner1.cancelActive();
    await runner1.waitForIdle();

    // Restart with HandoffManager + createPortalRouter + TaskRunner #2.
    const handoffs2 = new HandoffManager(store2);
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/dashboard`,
      pages: {
        "/dashboard": {
          title: "Account Dashboard",
          elements: [],
          pageText: "Signed in as Alice. Balance: $120.00",
        },
      },
    });

    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Signed-in dashboard verified.",
              evidence: [
                {
                  criterion: "Reach signed-in dashboard",
                  toolCallId: lookId,
                  quote: "Signed in as Alice",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 85, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 2,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueJsonData({ verdict: "met", reason: "Fresh look confirmed dashboard." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    const portalRouter = createPortalRouter({
      forToken: async () => ({ handoffs: handoffs2, engine: engine2 }),
      onResolved: async (h) => {
        await runner2.resolveHandoff(h.id, "resumed");
      },
    });

    await runner2.resumePending();

    // Original portalUrl token still authenticates on /portal after restart.
    const pageRes = await invokeRouter(portalRouter, {
      method: "GET",
      url: `/${encodeURIComponent(rawToken)}`,
    });
    expect(pageRes.status).toBe(200);

    const statusRes = await invokeRouter(portalRouter, {
      method: "GET",
      url: `/status?token=${encodeURIComponent(rawToken)}`,
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      active: true,
      reason: "Owner needs to sign in",
    });

    const resumeRes = await invokeRouter(portalRouter, {
      method: "POST",
      url: "/resume",
      headers: { "x-portal-token": rawToken },
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body).toEqual({ ok: true });

    await runner2.waitForIdle();

    // Token cannot be reused once resolved.
    const reuseRes = await invokeRouter(portalRouter, {
      method: "GET",
      url: `/status?token=${encodeURIComponent(rawToken)}`,
    });
    expect(reuseRes.status).toBe(403);

    const calls = await store2.toolCalls.listByTask(taskId);
    expect(calls.some((c) => c.toolName === "look" && !c.isError)).toBe(true);
    const handoffCall = calls.find((c) => c.toolName === "hand_off");
    expect(handoffCall?.resultText).toContain("Signed in as Alice");

    const finalTask = await store2.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");
  });

  it("4. Killed while waiting_user: answerQuestion wakes task and finishes done", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/item`,
      pages: {
        "/item": {
          title: "Running Shoes",
          elements: [{ ref: "s1", role: "select", name: "Size" }],
          pageText: "Running Shoes - Select Size",
        },
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Ask owner for shoe size and record selection" });
    llm1.queueToolCall("ask_user", { question: "What shoe size do you want?" });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Check running shoes",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => {
      const t = await store1.tasks.get(taskId);
      return t?.status === "waiting_user" && t.pendingQuestion === "What shoe size do you want?";
    });

    const store2 = store1.clone();
    await runner1.cancelActive();
    await runner1.waitForIdle();

    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/item`,
      pages: {
        "/item": {
          title: "Running Shoes",
          elements: [{ ref: "s1", role: "select", name: "Size" }],
          pageText: "Running Shoes - Size 10 selected",
        },
      },
    });

    const llm2 = new FakeLlm();
    llm2.queueCall((req) => {
      const askId = findLastToolCallId(req, "ask_user");
      expect(findLastToolResultText(req, askId)).toContain("Size 10");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "look",
            input: {},
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 2,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Owner selected Size 10.",
              evidence: [
                {
                  criterion: "Ask owner for shoe size and record selection",
                  toolCallId: lookId,
                  quote: "Size 10 selected",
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
    llm2.queueJsonData({ verdict: "met", reason: "Owner answered Size 10 and look confirmed it." });

    const runner2 = new TaskRunner({
      store: store2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    await runner2.resumePending();
    const answered = await runner2.answerQuestion(taskId, "Size 10");
    expect(answered).toBe(true);

    await runner2.waitForIdle();

    const finalTask = await store2.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");
    expect(finalTask?.pendingQuestion).toBeNull();
  });

  it("5. Killed with unsent outbox result: OutboxWorker delivers message exactly once after restart and marks it sent", async () => {
    const store1 = new FakeStore();
    const shopUrl = "http://127.0.0.1:4100";
    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/item`,
      pages: {
        "/item": { title: "Item", elements: [], pageText: "Price: $19.99" },
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Check item price" });
    llm1.queueToolCall("look", {});
    llm1.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Item costs $19.99.",
              evidence: [
                {
                  criterion: "Check item price",
                  toolCallId: lookId,
                  quote: "Price: $19.99",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 70, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 2,
        model: "claude-sonnet-4-5",
      };
    });
    llm1.queueJsonData({ verdict: "met", reason: "Price verified." });

    const runner1 = new TaskRunner({
      store: store1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Check price",
    });
    const taskId = (started as { taskId: string }).taskId;
    await runner1.waitForIdle();

    // Process crashed right after finishing task, before OutboxWorker delivered result.
    const preCrashOutbox = store1.snapshotState().outbox;
    expect(preCrashOutbox).toHaveLength(1);
    expect(preCrashOutbox[0].status).toBe("pending");
    const outboxId = preCrashOutbox[0].id;

    const store2 = store1.clone();
    const sender2 = new RecordingSender();
    const outbox2 = new OutboxWorker({ store: store2 });
    outbox2.registerSender(sender2);

    const sentFirst = await outbox2.dispatchOnce();
    const sentSecond = await outbox2.dispatchOnce();

    expect(sentFirst).toBe(1);
    expect(sentSecond).toBe(0);
    expect(sender2.texts).toHaveLength(1);
    expect(sender2.texts[0]).toMatchObject({
      taskId,
      text: "Item costs $19.99.",
    });

    const updatedRow = store2.snapshotState().outbox.find((r) => r.id === outboxId);
    expect(updatedRow?.status).toBe("sent");
    expect(updatedRow?.sentAt).not.toBeNull();
  });
});

// Probe live Postgres once cleanly so CI/offline environments skip without errors.
const liveDbUrl =
  process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
let pgAvailable = false;

if (liveDbUrl) {
  const probePool = new Pool({
    connectionString: liveDbUrl,
    connectionTimeoutMillis: 1500,
  });
  try {
    await probePool.query("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  } finally {
    await probePool.end().catch(() => {});
  }
}

describe.skipIf(!pgAvailable)("6. Real Postgres kill-and-resume (waiting_approval)", () => {
  const testSchema = `killresume_test_${randomUUID().replace(/-/g, "")}`;
  let adminPool: Pool;
  let pool1: Pool;
  let pool2: Pool;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: liveDbUrl });
    await adminPool.query(`CREATE SCHEMA ${testSchema}`);

    pool1 = new Pool({
      connectionString: liveDbUrl,
      options: `-c search_path=${testSchema},public`,
    });
    await runMigrations(pool1);

    pool2 = new Pool({
      connectionString: liveDbUrl,
      options: `-c search_path=${testSchema},public`,
    });
  });

  afterAll(async () => {
    await pool1?.end().catch(() => {});
    await pool2?.end().catch(() => {});
    if (adminPool) {
      await adminPool
        .query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`)
        .catch(() => {});
      await adminPool.end().catch(() => {});
    }
  });

  it("kills runner1 in waiting_approval on PgStore #1, resumes on PgStore #2, approves with Argon2id passcode + TOTP, and marks task done + approval used", async () => {
    const pgStore1 = new PgStore(pool1, await ownerUserId(pool1));
    const { store: killableStore1, kill: killRunner1 } = createKillableStore(pgStore1);

    const shopUrl = "http://127.0.0.1:4100";
    const auth1 = new AuthServiceImpl({
      store: killableStore1,
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    await auth1.setPasscode("7359");
    const totp = await auth1.setupTotp("owner@example.com", "AgentPgTest");

    const engine1 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": {
          title: "Checkout",
          elements: [{ ref: "b1", role: "button", name: "Place order" }],
          pageText: "Grand Total: $89.00",
        },
      },
      transitions: {
        "/checkout|button|Place order": "/order-confirmed",
      },
    });

    const llm1 = new FakeLlm();
    llm1.queueToolCall("note", { kind: "criteria", text: "Confirm $89.00 order placement" });
    llm1.queueToolCall("look", {});
    llm1.queueToolCall("act", {
      steps: [{ action: "click", role: "button", name: "Place order" }],
    });

    let capturedApprovalUrl: string | undefined;
    let capturedApprovalId: string | undefined;

    const runner1 = new TaskRunner({
      store: killableStore1,
      engine: engine1,
      llm: llm1,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      auth: auth1,
      getApprovalBaseUrl: () => "http://127.0.0.1:4200",
    });

    runner1.onEvent((ev: TaskEvent) => {
      if (ev.type === "approval-requested") {
        capturedApprovalId = ev.approvalId;
        capturedApprovalUrl = ev.approvalUrl;
      }
    });

    const started = await runner1.submitMessage({
      channel: "telegram",
      text: "Buy item for $89",
    });
    const taskId = (started as { taskId: string }).taskId;

    await waitForCondition(async () => {
      const t = await pgStore1.tasks.get(taskId);
      return t?.status === "waiting_approval" && capturedApprovalUrl !== undefined;
    });

    // Hard-kill runner1 without mutating Postgres, then close PgStore #1.
    killRunner1();
    await pgStore1.close();

    // Open brand-new PgStore #2, AuthServiceImpl #2, and TaskRunner #2.
    const pgStore2 = new PgStore(pool2, await ownerUserId(pool2));
    const auth2 = new AuthServiceImpl({
      store: pgStore2,
      encryptionKey: TEST_ENCRYPTION_KEY,
    });
    const engine2 = new FakeEngine({
      initialUrl: `${shopUrl}/checkout`,
      pages: {
        "/checkout": {
          title: "Checkout",
          elements: [{ ref: "b1", role: "button", name: "Place order" }],
          pageText: "Grand Total: $89.00",
        },
        "/order-confirmed": {
          title: "Confirmation",
          elements: [],
          pageText: "Order #PG-505 confirmed ($89.00)",
        },
      },
      transitions: {
        "/checkout|button|Place order": "/order-confirmed",
      },
    });

    const llm2 = new FakeLlm();
    llm2.queueToolCall("look", {});
    llm2.queueCall((req) => {
      const lookId = findLastToolCallId(req, "look");
      return {
        contentBlocks: [],
        text: "",
        toolUses: [
          {
            id: randomUUID(),
            name: "finish",
            input: {
              status: "done",
              summary: "Order #PG-505 confirmed ($89.00).",
              evidence: [
                {
                  criterion: "Confirm $89.00 order placement",
                  toolCallId: lookId,
                  quote: "Order #PG-505 confirmed ($89.00)",
                },
              ],
            },
          },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 3,
        model: "claude-sonnet-4-5",
      };
    });
    llm2.queueJsonData({ verdict: "met", reason: "Order #PG-505 confirmed in Postgres run." });

    const runner2 = new TaskRunner({
      store: pgStore2,
      engine: engine2,
      llm: llm2,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      auth: auth2,
    });

    const approvalRouter = createApprovalRouter({ forToken: async () => ({ auth: auth2, store: pgStore2 }) });

    await runner2.resumePending();

    const parsedUrl = new URL(capturedApprovalUrl!);
    const token = parsedUrl.searchParams.get("token")!;
    const decisionRes = await invokeRouter(approvalRouter, {
      method: "POST",
      url: `/${capturedApprovalId!}/decision?token=${encodeURIComponent(token)}`,
      jsonBody: {
        decision: "approve",
        passcode: "7359",
        secondFactorCode: generateTotpCode(totp.secretBase32),
      },
    });
    expect(decisionRes.status).toBe(200);

    await runner2.waitForIdle();

    expect(engine2.ran).toEqual([
      { action: "click", role: "button", name: "Place order" },
    ]);

    const finalTask = await pgStore2.tasks.get(taskId);
    expect(finalTask?.status).toBe("done");

    const finalApproval = await pgStore2.approvals.get(capturedApprovalId!);
    expect(finalApproval?.status).toBe("used");
  });
});
