import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { Router } from "express";
import { describe, expect, it, vi } from "vitest";
import { NoopMailAdapter, SmtpMailAdapter } from "../src/adapters/mail/smtp";
import { createApprovalRouter } from "../src/auth/approvalPage";
import {
  buildOtpAuthUrl,
  decryptSecret,
  encryptSecret,
  generateTotpCode,
  generateTotpSecretBase32,
  hashPasscode,
  hashToken,
  verifyPasscodeHash,
  verifyTotpCode,
} from "../src/auth/crypto";
import { AuthServiceImpl, type AuthServiceOptions } from "../src/auth/service";
import type { AuditEntry } from "../src/model/accounts";
import type { ApprovalRecord } from "../src/model/types";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeMail, FakeStore } from "./fakes";

const TEST_ENCRYPTION_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WRONG_ENCRYPTION_KEY =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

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

describe("auth/crypto", () => {
  it("hashes passcodes with Argon2id and verifies right vs wrong passcodes", async () => {
    const hash1 = await hashPasscode("482910");
    const hash2 = await hashPasscode("482910");

    expect(hash1.startsWith("$argon2id$")).toBe(true);
    expect(hash2.startsWith("$argon2id$")).toBe(true);
    expect(hash1).not.toBe(hash2);

    expect(await verifyPasscodeHash(hash1, "482910")).toBe(true);
    expect(await verifyPasscodeHash(hash1, "000000")).toBe(false);
    expect(await verifyPasscodeHash(hash1, "")).toBe(false);
  });

  it("encrypts TOTP secrets with AES-256-GCM without leaking plaintext and fails with wrong key", () => {
    const secret = generateTotpSecretBase32();
    expect(secret).toMatch(/^[A-Z2-7]{16,}$/);

    const encrypted1 = encryptSecret(secret, TEST_ENCRYPTION_KEY);
    const encrypted2 = encryptSecret(secret, TEST_ENCRYPTION_KEY);

    expect(encrypted1).not.toContain(secret);
    expect(encrypted1).not.toBe(encrypted2);

    expect(decryptSecret(encrypted1, TEST_ENCRYPTION_KEY)).toBe(secret);
    expect(() => decryptSecret(encrypted1, WRONG_ENCRYPTION_KEY)).toThrow();
  });

  it("generates otpauth URLs and verifies TOTP codes within ±1 time step", () => {
    const secret = generateTotpSecretBase32();
    const url = buildOtpAuthUrl(secret, "owner@example.com", "AgentBrowser");
    expect(url).toMatch(/^otpauth:\/\/totp\//);
    expect(url).toContain(`secret=${secret}`);
    expect(url).toContain("issuer=AgentBrowser");

    const nowMs = 1_700_000_000_000;
    const currentCode = generateTotpCode(secret, nowMs);
    const prevStepCode = generateTotpCode(secret, nowMs - 30_000);
    const nextStepCode = generateTotpCode(secret, nowMs + 30_000);
    const staleCode = generateTotpCode(secret, nowMs - 90_000);

    expect(currentCode).toMatch(/^\d{6}$/);
    expect(verifyTotpCode(secret, currentCode, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, `${currentCode.slice(0, 3)} ${currentCode.slice(3)}`, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, `${currentCode.slice(0, 3)}-${currentCode.slice(3)}`, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, prevStepCode, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, nextStepCode, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, staleCode, nowMs)).toBe(false);
    expect(verifyTotpCode(secret, "12345", nowMs)).toBe(false);
    expect(verifyTotpCode(secret, "1234567", nowMs)).toBe(false);
    expect(verifyTotpCode(secret, "abcdef", nowMs)).toBe(false);
  });

  it("matches official RFC 6238 SHA-1 TOTP test vectors", () => {
    const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(generateTotpCode(rfcSecret, 59_000)).toBe("287082");
    expect(generateTotpCode(rfcSecret, 1_111_111_109_000)).toBe("081804");
    expect(verifyTotpCode(rfcSecret, "287 082", 59_000)).toBe(true);
    expect(verifyTotpCode(rfcSecret, "081-804", 1_111_111_109_000)).toBe(true);
  });

  it("hashes tokens deterministically with sha256", () => {
    const h1 = hashToken("raw-secret-token");
    const h2 = hashToken("raw-secret-token");
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe("raw-secret-token");
  });
});

describe("AuthServiceImpl (§9 & §11)", () => {
  async function createConfiguredAuth(opts: {
    nowMs?: number;
    maxAttempts?: number;
    fallbackCodeTtlSeconds?: number;
    mail?: FakeMail;
    audit?: AuthServiceOptions["audit"];
  } = {}) {
    let currentMs = opts.nowMs ?? 1_700_000_000_000;
    const store = new FakeStore();
    const mail = opts.mail ?? new FakeMail(true);
    const auth = new AuthServiceImpl({
      store,
      encryptionKey: TEST_ENCRYPTION_KEY,
      mail,
      ownerEmail: "owner@example.com",
      maxAttempts: opts.maxAttempts ?? 5,
      fallbackCodeTtlSeconds: opts.fallbackCodeTtlSeconds ?? 300,
      now: () => new Date(currentMs),
      audit: opts.audit,
    });

    await auth.setPasscode("739104");
    const totpSetup = await auth.setupTotp("owner@example.com", "AgentBrowser");

    return {
      store,
      mail,
      auth,
      totpSecret: totpSetup.secretBase32,
      getNowMs: () => currentMs,
      advanceMs: (deltaMs: number) => {
        currentMs += deltaMs;
      },
    };
  }

  it("requires BOTH valid passcode and valid TOTP for full approvals", async () => {
    const { store, auth, totpSecret, getNowMs } = await createConfiguredAuth();

    // Secrets are stored hashed/encrypted, never plaintext
    const storedSnapshot = JSON.stringify(store.snapshotState());
    expect(storedSnapshot).not.toContain("739104");
    expect(storedSnapshot).not.toContain(totpSecret);

    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-1",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $149.00 on shop.example.com",
    });

    const validTotp = generateTotpCode(totpSecret, getNowMs());

    // Wrong passcode
    const wrongPass = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "000000",
      secondFactorCode: validTotp,
    });
    expect(wrongPass.ok).toBe(false);
    expect(wrongPass.status).toBe("pending");

    // Wrong TOTP
    const wrongTotp = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: validTotp === "000000" ? "111111" : "000000",
    });
    expect(wrongTotp.ok).toBe(false);
    expect(wrongTotp.status).toBe("pending");

    // Missing factors
    const missingFactors = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
    });
    expect(missingFactors.ok).toBe(false);

    // Wrong token rejected
    const wrongToken = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken: "wrong-token",
      decision: "approve",
      passcode: "739104",
      secondFactorCode: validTotp,
    });
    expect(wrongToken.ok).toBe(false);

    // Valid passcode + valid TOTP succeeds
    const okRes = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: validTotp,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe("approved");
  });

  it("writes each approval decision to the audit log, and still decides when the audit write fails", async () => {
    const entries: AuditEntry[] = [];
    const { auth, totpSecret, getNowMs } = await createConfiguredAuth({ audit: async (e) => void entries.push(e) });
    const step = { action: "click" as const, role: "button", name: "Pay now" };
    const full = await auth.createApprovalRequest({ taskId: "t", level: "full", step, site: "s", summary: "Pay" });
    await auth.submitApprovalDecision({ approvalId: full.approval.id, rawToken: full.rawToken, decision: "approve", passcode: "000000" });
    await auth.submitApprovalDecision({
      approvalId: full.approval.id,
      rawToken: full.rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: generateTotpCode(totpSecret, getNowMs()),
    });
    const denied = await auth.createApprovalRequest({ taskId: "t", level: "one_tap", step, site: "s", summary: "Pay" });
    await auth.submitApprovalDecision({ approvalId: denied.approval.id, rawToken: denied.rawToken, decision: "deny" });
    expect(entries.map((e) => [e.action, e.outcome, e.target])).toEqual([
      ["approval.approve", "fail", full.approval.id],
      ["approval.approve", "ok", full.approval.id],
      ["approval.deny", "ok", denied.approval.id],
    ]);

    const broken = await createConfiguredAuth({ audit: async () => Promise.reject(new Error("db down")) });
    const req = await broken.auth.createApprovalRequest({ taskId: "t", level: "one_tap", step, site: "s", summary: "Pay" });
    expect((await broken.auth.submitApprovalDecision({ approvalId: req.approval.id, rawToken: req.rawToken, decision: "approve" })).ok).toBe(true);
  });

  it("allows one_tap approval without passcode or TOTP", async () => {
    const { auth } = await createConfiguredAuth();
    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-2",
      level: "one_tap",
      step: { action: "click", role: "button", name: "Send message" },
      site: "shop.example.com",
      summary: "Send message on shop.example.com",
    });

    const res = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("approved");
  });

  it("locks approval after 5 wrong attempts and blocks subsequent valid codes", async () => {
    const { auth, totpSecret, getNowMs } = await createConfiguredAuth({
      maxAttempts: 5,
    });
    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-3",
      level: "full",
      step: { action: "click", role: "button", name: "Place order" },
      site: "shop.example.com",
      summary: "Place order on shop.example.com",
    });

    for (let i = 0; i < 4; i += 1) {
      const attempt = await auth.submitApprovalDecision({
        approvalId: approval.id,
        rawToken,
        decision: "approve",
        passcode: "111111",
        secondFactorCode: "222222",
      });
      expect(attempt.ok).toBe(false);
      expect(attempt.status).toBe("pending");
    }

    const fifth = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "111111",
      secondFactorCode: "222222",
    });
    expect(fifth.ok).toBe(false);
    expect(fifth.status).toBe("locked");

    // 6th attempt with RIGHT passcode & TOTP must still fail
    const sixthValid = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: generateTotpCode(totpSecret, getNowMs()),
    });
    expect(sixthValid.ok).toBe(false);
    expect(sixthValid.status).toBe("locked");
  });

  it("rejects expired approvals with status === 'expired'", async () => {
    const { auth, totpSecret, advanceMs, getNowMs } = await createConfiguredAuth();
    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-4",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $40.00",
      ttlSeconds: 60,
    });

    advanceMs(61_000);

    const res = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: generateTotpCode(totpSecret, getNowMs()),
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("expired");
  });

  it("enforces single-use consumeApprovalForExecution sequentially and under concurrency", async () => {
    const { auth, totpSecret, getNowMs } = await createConfiguredAuth();

    // Sequential check
    const req1 = await auth.createApprovalRequest({
      taskId: "task-5a",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $50.00",
    });
    await auth.submitApprovalDecision({
      approvalId: req1.approval.id,
      rawToken: req1.rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: generateTotpCode(totpSecret, getNowMs()),
    });

    const firstConsume = await auth.consumeApprovalForExecution(req1.approval.id);
    expect(firstConsume).not.toBeNull();
    expect(firstConsume?.status).toBe("used");
    expect(firstConsume?.usedAt).not.toBeNull();

    const secondConsume = await auth.consumeApprovalForExecution(req1.approval.id);
    expect(secondConsume).toBeNull();

    // Concurrent Promise.all check
    const req2 = await auth.createApprovalRequest({
      taskId: "task-5b",
      level: "full",
      step: { action: "click", role: "button", name: "Buy now" },
      site: "shop.example.com",
      summary: "Buy $75.00",
    });
    await auth.submitApprovalDecision({
      approvalId: req2.approval.id,
      rawToken: req2.rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: generateTotpCode(totpSecret, getNowMs()),
    });

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        auth.consumeApprovalForExecution(req2.approval.id)
      )
    );
    const succeeded = concurrent.filter(
      (item: ApprovalRecord | null): item is ApprovalRecord => item !== null
    );
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]?.status).toBe("used");
  });

  it("supports single-use, expiring email fallback codes stored hashed in auth_secrets", async () => {
    const { store, mail, auth, advanceMs } = await createConfiguredAuth({
      fallbackCodeTtlSeconds: 120,
    });
    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-6",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $99.00 on shop.example.com",
    });

    const sendRes = await auth.sendEmailFallbackCode(approval.id);
    expect(sendRes.sent).toBe(true);
    expect(mail.sent).toHaveLength(1);
    const mailedCode = mail.sent[0].code;
    expect(mailedCode).toMatch(/^\d{6}$/);

    // Hash stored in authSecrets, raw code never stored
    const secrets = await store.authSecrets.get();
    expect(secrets?.fallbackCodeHash).toBeTruthy();
    expect(secrets?.fallbackCodeHash).not.toBe(mailedCode);
    expect(JSON.stringify(store.snapshotState())).not.toContain(mailedCode);

    // Approving with fallback code succeeds once and clears it
    const approveRes = await auth.submitApprovalDecision({
      approvalId: approval.id,
      rawToken,
      decision: "approve",
      passcode: "739104",
      secondFactorCode: mailedCode,
      useFallbackEmailCode: true,
    });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.status).toBe("approved");
    expect((await store.authSecrets.get())?.fallbackCodeHash).toBeNull();
    expect(await auth.verifyEmailFallbackCode(mailedCode)).toBe(false);

    // Expired fallback code is rejected
    const { approval: approval2 } = await auth.createApprovalRequest({
      taskId: "task-6b",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $10.00",
    });
    await auth.sendEmailFallbackCode(approval2.id);
    const secondMailed = mail.sent[1].code;
    expect(
      await auth.verifyEmailFallbackCode(
        `${secondMailed.slice(0, 3)} ${secondMailed.slice(3)}`
      )
    ).toBe(true);

    const { approval: approval3 } = await auth.createApprovalRequest({
      taskId: "task-6c",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $12.00",
    });
    await auth.sendEmailFallbackCode(approval3.id);
    const thirdMailed = mail.sent[2].code;
    expect(
      await auth.verifyEmailFallbackCode(
        `${thirdMailed.slice(0, 3)}-${thirdMailed.slice(3)}`
      )
    ).toBe(true);

    const { approval: approval4 } = await auth.createApprovalRequest({
      taskId: "task-6d",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $15.00",
    });
    await auth.sendEmailFallbackCode(approval4.id);
    const fourthMailed = mail.sent[3].code;
    advanceMs(121_000);
    expect(await auth.verifyEmailFallbackCode(fourthMailed)).toBe(false);
  });

  it("rejects passcodes submitted via Telegram, Terminal, or Phone without storing or sending to LLM", async () => {
    const { store, auth } = await createConfiguredAuth();

    expect(auth.looksLikePasscode("739104")).toBe(true);
    expect(auth.looksLikePasscode("1234")).toBe(true);
    expect(auth.looksLikePasscode("12345678")).toBe(true);
    expect(auth.looksLikePasscode("Buy a cricket bat")).toBe(false);

    const engine = new FakeEngine({
      initialUrl: "http://127.0.0.1:4100/",
      pages: { "/": { title: "Shop", elements: [] } },
    });
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      auth,
      shopUrl: "http://127.0.0.1:4100",
      allowRealWeb: false,
    });

    for (const channel of ["telegram", "terminal", "phone"] as const) {
      const result = await runner.submitMessage({
        channel,
        text: "739104",
      });
      expect(result.action).toBe("rejected_secret");
      if (result.action === "rejected_secret") {
        expect(result.reason).toMatch(/change your passcode/i);
      }
    }

    // Never stored in messages, llm_calls, or memory tables
    const state = store.snapshotState();
    expect(state.messages).toHaveLength(0);
    expect(state.llmCalls).toHaveLength(0);
    expect(state.episodes).toHaveLength(0);
    expect(state.knowledge).toHaveLength(0);
    expect(state.personaFacts).toHaveLength(0);
    expect(state.personaPreferences).toHaveLength(0);
    expect(llm.callRequests).toHaveLength(0);

    // Owner was warned via outbox on each channel, without echoing the passcode
    expect(state.outbox).toHaveLength(3);
    for (const entry of state.outbox) {
      expect(String(entry.payload.text)).toMatch(/change your passcode/i);
      expect(JSON.stringify(entry.payload)).not.toContain("739104");
    }
  });
});

describe("createApprovalRouter (§9)", () => {
  async function setupRouter() {
    const nowMs = 1_700_000_000_000;
    const store = new FakeStore();
    const auth = new AuthServiceImpl({
      store,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: () => new Date(nowMs),
    });
    await auth.setPasscode("739104");
    const totp = await auth.setupTotp("owner@example.com", "AgentBrowser");
    const onResolved = vi.fn();
    const router = createApprovalRouter({ forToken: async () => ({ auth, store }), onResolved });
    return {
      store,
      auth,
      totpSecret: totp.secretBase32,
      nowMs,
      onResolved,
      router,
    };
  }

  it("serves GET /:id?token=... with no-store, rejects bad tokens with 403, and handles approve/deny without leaking secrets", async () => {
    const { store, auth, totpSecret, nowMs, onResolved, router } =
      await setupRouter();

    const { approval, rawToken } = await auth.createApprovalRequest({
      taskId: "task-web-1",
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "shop.example.com",
      summary: "Pay $149.00 on shop.example.com",
    });

    // Missing or invalid token -> 403
    const missingTokenRes = await invokeRouter(router, {
      method: "GET",
      url: `/${approval.id}`,
    });
    expect(missingTokenRes.status).toBe(403);
    expect(missingTokenRes.headers["cache-control"]).toBe("no-store");

    const invalidTokenRes = await invokeRouter(router, {
      method: "GET",
      url: `/${approval.id}?token=bad-token`,
    });
    expect(invalidTokenRes.status).toBe(403);
    expect(invalidTokenRes.headers["cache-control"]).toBe("no-store");

    // Valid token -> 200 HTML with summary, Cache-Control: no-store, no secrets
    const validGetRes = await invokeRouter(router, {
      method: "GET",
      url: `/${approval.id}?token=${encodeURIComponent(rawToken)}`,
    });
    expect(validGetRes.status).toBe(200);
    expect(validGetRes.headers["cache-control"]).toBe("no-store");
    const html = String(validGetRes.body);
    expect(html).toContain("Pay $149.00 on shop.example.com");
    expect(html).not.toContain("739104");
    expect(html).not.toContain(totpSecret);
    expect(html).not.toContain(approval.tokenHash);

    // POST decision with invalid token -> 403
    const badPostRes = await invokeRouter(router, {
      method: "POST",
      url: `/${approval.id}/decision?token=bad-token`,
      jsonBody: {
        token: "bad-token",
        decision: "approve",
        passcode: "739104",
        secondFactorCode: generateTotpCode(totpSecret, nowMs),
      },
    });
    expect(badPostRes.status).toBe(403);

    // POST decision approve with valid credentials -> 200, Cache-Control: no-store, no secrets echoed
    const validCode = generateTotpCode(totpSecret, nowMs);
    const approveRes = await invokeRouter(router, {
      method: "POST",
      url: `/${approval.id}/decision?token=${encodeURIComponent(rawToken)}`,
      jsonBody: {
        token: rawToken,
        decision: "approve",
        passcode: "739104",
        secondFactorCode: validCode,
      },
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.headers["cache-control"]).toBe("no-store");
    const approveSerialized = JSON.stringify(approveRes.body);
    expect(approveSerialized).not.toContain("739104");
    expect(approveSerialized).not.toContain(validCode);
    expect(approveSerialized).not.toContain(totpSecret);
    expect((await store.approvals.get(approval.id))?.status).toBe("approved");
    expect(onResolved).toHaveBeenCalledTimes(1);

    // Second request for deny on a fresh approval
    const req2 = await auth.createApprovalRequest({
      taskId: "task-web-2",
      level: "full",
      step: { action: "click", role: "button", name: "Delete account" },
      site: "shop.example.com",
      summary: "Delete account on shop.example.com",
    });
    const denyRes = await invokeRouter(router, {
      method: "POST",
      url: `/${req2.approval.id}/decision?token=${encodeURIComponent(req2.rawToken)}`,
      jsonBody: {
        token: req2.rawToken,
        decision: "deny",
      },
    });
    expect(denyRes.status).toBe(200);
    expect(denyRes.headers["cache-control"]).toBe("no-store");
    expect((await store.approvals.get(req2.approval.id))?.status).toBe("denied");
    expect(onResolved).toHaveBeenCalledTimes(2);
  });
});

describe("Mail adapters (smtp / noop)", () => {
  it("reports unconfigured on NoopMailAdapter and rejects sendCode", async () => {
    const noop = new NoopMailAdapter();
    expect(noop.isConfigured()).toBe(false);
    await expect(
      noop.sendCode("owner@example.com", "123456", "Approve payment")
    ).rejects.toThrow();
  });

  it("reports configuration status on SmtpMailAdapter", async () => {
    const unconfigured = new SmtpMailAdapter({});
    expect(unconfigured.isConfigured()).toBe(false);
    await expect(
      unconfigured.sendCode("owner@example.com", "123456", "Approve payment")
    ).rejects.toThrow();

    const configured = new SmtpMailAdapter({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      user: "mailer@example.com",
      pass: "app-password",
      from: "agent@example.com",
    });
    expect(configured.isConfigured()).toBe(true);
  });
});
