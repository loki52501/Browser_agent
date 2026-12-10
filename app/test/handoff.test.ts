import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { Router } from "express";
import { describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/model/accounts";
import type { Snapshot } from "../src/model/types";
import { detectVerificationGate, HandoffManager } from "../src/runner/handoff";
import { createPortalRouter } from "../src/runner/portal/router";
import { FakeEngine, FakeStore } from "./fakes";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    url: "https://shop.example.com/",
    title: "Demo Shop",
    elements: [],
    ...overrides,
  };
}

interface MockPortalResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function invokePortalRouter(
  router: Router,
  opts: {
    method: "GET" | "POST";
    url: string;
    headers?: Record<string, string>;
    jsonBody?: unknown;
  }
): Promise<MockPortalResponse> {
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

  return new Promise<MockPortalResponse>((resolve, reject) => {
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
    res.end = (chunk?: unknown) => {
      res.headersSent = true;
      finish(res.statusCode, chunk);
      return res;
    };

    router(req as any, res as any, (err?: unknown) => {
      if (err) reject(err);
      else if (!settled) reject(new Error(`Route not handled: ${opts.method} ${opts.url}`));
    });
  });
}

describe("detectVerificationGate", () => {
  it("detects CAPTCHA challenges from URL or page text", () => {
    const captchaUrl = detectVerificationGate(
      makeSnapshot({ url: "https://shop.example.com/challenge/captcha" })
    );
    expect(captchaUrl).toBeTruthy();

    const captchaText = detectVerificationGate(
      makeSnapshot({
        title: "Security Check",
        pageText: "Please verify you are human via Cloudflare Turnstile.",
      })
    );
    expect(captchaText).toBeTruthy();
  });

  it("detects MFA / 2FA verification prompts from URL or page text", () => {
    const mfaUrl = detectVerificationGate(
      makeSnapshot({ url: "https://shop.example.com/mfa/verify" })
    );
    expect(mfaUrl).toBeTruthy();

    const mfaText = detectVerificationGate(
      makeSnapshot({
        title: "Two-Factor Authentication",
        pageText: "Enter the verification code from your authenticator app.",
      })
    );
    expect(mfaText).toBeTruthy();
  });

  it("detects login pages and password fields", () => {
    const loginUrl = detectVerificationGate(
      makeSnapshot({ url: "https://shop.example.com/signin" })
    );
    expect(loginUrl).toBeTruthy();

    const passwordField = detectVerificationGate(
      makeSnapshot({
        url: "https://shop.example.com/checkout",
        elements: [{ ref: "e1", role: "textbox", name: "Password" }],
      })
    );
    expect(passwordField).toBeTruthy();
  });

  it("returns null for ordinary pages without verification gates", () => {
    const normal = detectVerificationGate(
      makeSnapshot({
        url: "https://shop.example.com/bats",
        title: "Cricket Bats",
        elements: [
          { ref: "e1", role: "textbox", name: "Search catalog" },
          { ref: "e2", role: "button", name: "Add to cart" },
        ],
        pageText: "Grade-A English Willow Bat - $149.00",
      })
    );
    expect(normal).toBeNull();
  });
});

describe("HandoffManager (§6 & §7)", () => {
  it("stores only sha256 tokenHash in Store and survives FakeStore.clone() restart", async () => {
    const store1 = new FakeStore();
    const manager1 = new HandoffManager(store1);

    const { handoff, rawToken } = await manager1.create({
      taskId: "task-ho-1",
      reason: "Sign in to shop.example.com",
      url: "https://shop.example.com/signin",
    });

    expect(handoff.status).toBe("pending");
    expect(handoff.tokenHash).toBe(sha256Hex(rawToken));
    expect(JSON.stringify(store1.snapshotState())).not.toContain(rawToken);

    const pending1 = await manager1.getPendingForTask("task-ho-1");
    expect(pending1?.id).toBe(handoff.id);

    // Simulate process restart with a cloned store
    const store2 = store1.clone();
    const manager2 = new HandoffManager(store2);

    const verifiedAfterRestart = await manager2.verifyToken(rawToken);
    expect(verifiedAfterRestart).not.toBeNull();
    expect(verifiedAfterRestart?.taskId).toBe("task-ho-1");
    expect(verifiedAfterRestart?.url).toBe("https://shop.example.com/signin");
    expect((await manager2.getPendingForTask("task-ho-1"))?.id).toBe(handoff.id);
  });

  it("writes the hand-off outcome to the audit log once, and only for a valid token", async () => {
    const entries: AuditEntry[] = [];
    const manager = new HandoffManager(new FakeStore(), 600, async (e) => void entries.push(e));
    const { handoff, rawToken } = await manager.create({ taskId: "task-ho-a", reason: "2FA", url: "https://shop.example.com/2fa" });
    await manager.resolveByToken("wrong-token", "resumed");
    await manager.resolveByToken(rawToken, "resumed");
    await manager.resolveByToken(rawToken, "cancelled");
    expect(entries.map((e) => [e.action, e.outcome, e.target])).toEqual([["handoff.resumed", "ok", handoff.id]]);
  });

  it("rejects invalid or expired tokens and resolves pending -> resumed/cancelled once", async () => {
    const store = new FakeStore();
    const manager = new HandoffManager(store);

    const { handoff, rawToken } = await manager.create({
      taskId: "task-ho-2",
      reason: "Complete 2FA",
      url: "https://shop.example.com/2fa",
    });

    expect(await manager.verifyToken("wrong-token")).toBeNull();
    expect(await manager.verifyToken("")).toBeNull();

    // First resolve transitions pending -> resumed
    const firstResolve = await manager.resolveByToken(rawToken, "resumed");
    expect(Boolean(firstResolve)).toBe(true);

    const storedAfterResume = await store.handoffs.get(handoff.id);
    expect(storedAfterResume?.status).toBe("resumed");
    expect(storedAfterResume?.resolvedAt).not.toBeNull();
    expect(await manager.getPendingForTask("task-ho-2")).toBeNull();

    // Second resolve is rejected and cannot flip status to cancelled
    const secondResolve = await manager.resolveByToken(rawToken, "cancelled");
    expect(Boolean(secondResolve)).toBe(false);
    expect((await store.handoffs.get(handoff.id))?.status).toBe("resumed");
    expect(await manager.verifyToken(rawToken)).toBeNull();

    // Expired handoff is rejected
    const expiredCreated = await manager.create({
      taskId: "task-ho-3",
      reason: "Complete CAPTCHA",
      url: "https://shop.example.com/captcha",
      ttlSeconds: -10,
    });
    expect(await manager.verifyToken(expiredCreated.rawToken)).toBeNull();

    // Cancel path
    const toCancel = await manager.create({
      taskId: "task-ho-4",
      reason: "Login required",
      url: "https://shop.example.com/login",
    });
    const cancelRes = await manager.resolveByToken(toCancel.rawToken, "cancelled");
    expect(Boolean(cancelRes)).toBe(true);
    expect((await store.handoffs.get(toCancel.handoff.id))?.status).toBe(
      "cancelled"
    );
  });
});

describe("createPortalRouter (§6)", () => {
  it("rejects missing/bad tokens with 403, serves frame/status, forwards type without logging, and resolves resume/cancel", async () => {
    const store = new FakeStore();
    const handoffs = new HandoffManager(store);
    const engine = new FakeEngine({
      initialUrl: "https://shop.example.com/signin",
      viewport: { width: 1280, height: 800 },
      pages: {
        "/signin": { title: "Sign In", elements: [] },
      },
    });
    const router = createPortalRouter({ forToken: async () => ({ handoffs, engine }) });

    const { handoff, rawToken } = await handoffs.create({
      taskId: "task-portal-1",
      reason: "Sign in to your account",
      url: "https://shop.example.com/signin",
    });

    // Missing and invalid tokens -> 403
    const noTokenStatus = await invokePortalRouter(router, {
      method: "GET",
      url: "/status",
    });
    expect(noTokenStatus.status).toBe(403);

    const badTokenFrame = await invokePortalRouter(router, {
      method: "GET",
      url: "/frame?token=bad-token",
    });
    expect(badTokenFrame.status).toBe(403);

    const badTokenType = await invokePortalRouter(router, {
      method: "POST",
      url: "/type",
      headers: { "x-portal-token": "bad-token" },
      jsonBody: { text: "secret" },
    });
    expect(badTokenType.status).toBe(403);
    expect(engine.insertedTexts).toHaveLength(0);

    // Valid token serves /status and /frame with no-store
    const statusRes = await invokePortalRouter(router, {
      method: "GET",
      url: `/status?token=${encodeURIComponent(rawToken)}`,
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers["cache-control"]).toBe("no-store");
    expect(statusRes.body).toMatchObject({
      active: true,
      handoffId: handoff.id,
      reason: "Sign in to your account",
      url: "https://shop.example.com/signin",
      viewport: { width: 1280, height: 800 },
    });

    const frameRes = await invokePortalRouter(router, {
      method: "GET",
      url: "/frame",
      headers: { "x-portal-token": rawToken },
    });
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers["cache-control"]).toBe("no-store");
    expect(frameRes.headers["content-type"]).toContain("image/png");
    expect(frameRes.headers["x-viewport-width"]).toBe("1280");
    expect(frameRes.headers["x-viewport-height"]).toBe("800");
    expect(frameRes.headers["x-page-url"]).toBe("https://shop.example.com/signin");
    expect(Buffer.isBuffer(frameRes.body)).toBe(true);

    // /type forwards typed secret directly to engine without logging it anywhere
    const consoleSpies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "debug").mockImplementation(() => {}),
    ];
    const typedSecret = "SuperS3cr3tP@ssword!";
    try {
      const typeRes = await invokePortalRouter(router, {
        method: "POST",
        url: "/type",
        headers: { "x-portal-token": rawToken },
        jsonBody: { text: typedSecret, submit: true },
      });
      expect(typeRes.status).toBe(200);
      expect(engine.insertedTexts).toEqual([typedSecret]);
      expect(engine.pressedKeys).toEqual(["Enter"]);
      expect(JSON.stringify(typeRes.body)).not.toContain(typedSecret);

      for (const spy of consoleSpies) {
        for (const call of spy.mock.calls) {
          expect(call.map(String).join(" ")).not.toContain(typedSecret);
        }
      }
    } finally {
      for (const spy of consoleSpies) {
        spy.mockRestore();
      }
    }

    // /resume resolves handoff and invalidates token afterwards
    const resumeRes = await invokePortalRouter(router, {
      method: "POST",
      url: "/resume",
      headers: { "x-portal-token": rawToken },
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body).toMatchObject({ ok: true });
    expect((await store.handoffs.get(handoff.id))?.status).toBe("resumed");

    const afterResume = await invokePortalRouter(router, {
      method: "GET",
      url: `/status?token=${encodeURIComponent(rawToken)}`,
    });
    expect(afterResume.status).toBe(403);

    // /cancel resolves handoff as cancelled
    const ho2 = await handoffs.create({
      taskId: "task-portal-2",
      reason: "Verify 2FA",
      url: "https://shop.example.com/2fa",
    });
    const cancelRes = await invokePortalRouter(router, {
      method: "POST",
      url: `/cancel?token=${encodeURIComponent(ho2.rawToken)}`,
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toMatchObject({ ok: true });
    expect((await store.handoffs.get(ho2.handoff.id))?.status).toBe("cancelled");
  });
});
