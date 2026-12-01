import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Approvals } from "../src/approvals";
import { eventToCallMessage, handleVapiWebhook } from "../src/channels/vapi";
import { AgentBrowserEngine, buildCommand } from "../src/engine/agentBrowser";
import { resolveStep } from "../src/engine/snapshotParser";
import type { Engine } from "../src/engine/Engine";
import { EventBus } from "../src/events";
import { detectVerificationGate, Handoffs } from "../src/handoff";
import { summarise } from "../src/panel/server";
import { buildPrompt, toPlan, type Planner, type PlanOutput } from "../src/planner/Planner";
import { createPortalRouter } from "../src/portal/router";
import { Runner } from "../src/runner";
import type { Snapshot, Step } from "../src/types";
import { FakeEngine, MemoryRecipes } from "./fakes";

describe("Handoffs & detectVerificationGate", () => {
  it("generates a single-use token and invalidates it after resume", async () => {
    const handoffs = new Handoffs(60_000);
    const { handoffId, token, outcome } = handoffs.request(
      "t1",
      "Sign in to Amazon",
      "https://www.amazon.com/ap/signin",
    );
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(handoffs.verifyToken("wrong-token")).toBeNull();
    expect(handoffs.verifyToken(token)).toEqual({
      handoffId,
      taskId: "t1",
      reason: "Sign in to Amazon",
      url: "https://www.amazon.com/ap/signin",
    });

    expect(handoffs.resolveByToken(token, "resumed")).toBe(true);
    expect(await outcome).toBe("resumed");
    expect(handoffs.verifyToken(token)).toBeNull();
    expect(handoffs.pending()).toBeNull();
  });

  it("detects CAPTCHA, MFA, and login pages while ignoring normal pages", () => {
    const captchaSnap: Snapshot = {
      url: "https://www.amazon.com/errors/validateCaptcha",
      title: "Amazon.com",
      elements: [],
      pageText: "Enter the characters you see below to continue shopping.",
    };
    expect(detectVerificationGate(captchaSnap)).toContain("bot check / CAPTCHA");

    const mfaSnap: Snapshot = {
      url: "https://www.amazon.com/ap/mfa",
      title: "Two-Step Verification",
      elements: [{ ref: "@e1", role: "textbox", name: "Enter OTP" }],
      pageText: "Enter the code we sent to your phone.",
    };
    expect(detectVerificationGate(mfaSnap)).toContain("MFA / 2FA");

    const loginSnap: Snapshot = {
      url: "https://www.amazon.com/ap/signin",
      title: "Amazon Sign-In",
      elements: [{ ref: "@e1", role: "textbox", name: "Password" }],
    };
    expect(detectVerificationGate(loginSnap)).toContain("Sign in");

    const normalSnap: Snapshot = {
      url: "https://www.amazon.com/s?k=ipad",
      title: "Amazon.com : ipad",
      elements: [{ ref: "@e1", role: "link", name: "Apple iPad (10th Generation)" }],
      pageText: "Results for ipad — $349.00",
    };
    expect(detectVerificationGate(normalSnap)).toBeNull();
  });
});

describe("Portal HTTP router", () => {
  const handoffs = new Handoffs(60_000);
  const fakeEngine: Engine = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    snapshot: vi.fn(async () => ({ url: "https://www.amazon.com/ap/signin", title: "Sign-In", elements: [] })),
    act: vi.fn(async () => []),
    url: vi.fn(async () => "https://www.amazon.com/ap/signin"),
    screenshot: vi.fn(async () => {}),
    screenshotBuffer: vi.fn(async () => Buffer.from("PNGDATA")),
    viewport: vi.fn(async () => ({ width: 1280, height: 720 })),
    mouseClick: vi.fn(async () => {}),
    mouseWheel: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
    pressKey: vi.fn(async () => {}),
  };

  let baseUrl = "";
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const app = express();
    app.use("/portal", createPortalRouter({ handoffs, engine: fakeEngine }));
    await new Promise<void>((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () => new Promise((r) => server.close(() => r()));
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeServer();
  });

  it("rejects unauthorized requests and forwards click, secret text, and resume with valid token", async () => {
    const unauth = await fetch(`${baseUrl}/portal/status?token=bad`);
    expect(unauth.status).toBe(403);

    const { token, outcome } = handoffs.request("t1", "Sign in to Amazon", "https://www.amazon.com/ap/signin");

    const statusRes = await fetch(`${baseUrl}/portal/status?token=${token}`);
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson).toMatchObject({ active: true, reason: "Sign in to Amazon" });

    const frameRes = await fetch(`${baseUrl}/portal/frame?token=${token}`);
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers.get("x-viewport-width")).toBe("1280");
    expect(await frameRes.text()).toBe("PNGDATA");

    await fetch(`${baseUrl}/portal/click`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-token": token },
      body: JSON.stringify({ x: 320, y: 240 }),
    });
    expect(fakeEngine.mouseClick).toHaveBeenCalledWith(320, 240);

    await fetch(`${baseUrl}/portal/type`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-token": token },
      body: JSON.stringify({ text: "my-secret-pass", submit: true }),
    });
    expect(fakeEngine.insertText).toHaveBeenCalledWith("my-secret-pass");
    expect(fakeEngine.pressKey).toHaveBeenCalledWith("Enter");

    await fetch(`${baseUrl}/portal/resume`, {
      method: "POST",
      headers: { "x-portal-token": token },
    });
    expect(await outcome).toBe("resumed");

    const afterResume = await fetch(`${baseUrl}/portal/status?token=${token}`);
    expect(afterResume.status).toBe(403);
  });
});

describe("Runner real-web + handoff + Vapi integration", () => {
  it("pauses when planner requests human verification and resumes after portal confirmation", async () => {
    const engine = new FakeEngine(
      { "/": [{ ref: "@e1", role: "button", name: "Continue" }] },
      {},
      "http://127.0.0.1:4100",
    );
    const bus = new EventBus();
    const approvals = new Approvals(60_000);
    const handoffs = new Handoffs(60_000);
    const recipes = new MemoryRecipes();

    let calls = 0;
    const planner: Planner = {
      async plan(): Promise<PlanOutput> {
        calls += 1;
        if (calls === 1) {
          return {
            done: false,
            summary: "",
            steps: [],
            needsHuman: true,
            humanReason: "Complete MFA verification on Amazon",
          };
        }
        return { done: true, summary: "Verified and ready!", steps: [] };
      },
    };

    const runner = new Runner({
      engine,
      planner,
      approvals,
      handoffs,
      allowRealWeb: true,
      getPortalBaseUrl: () => "https://demo.ts.net",
      bus,
      recipes,
      shopUrl: "http://127.0.0.1:4100",
      profile: {},
    });

    bus.on((e) => {
      if (e.type === "handoff-requested") {
        expect(e.portalUrl).toMatch(/^https:\/\/demo\.ts\.net\/portal\?token=/);
        const callMsg = eventToCallMessage(e);
        expect(callMsg).toContain("Complete MFA verification on Amazon");
        const panelState = summarise(bus.history());
        expect(panelState.current?.handoff?.portalUrl).toBe(e.portalUrl);

        void handleVapiWebhook(
          {
            message: {
              type: "tool-calls",
              call: { id: "c1", monitor: { controlUrl: "https://control.example/c1" } },
              toolCallList: [
                { id: "tc1", type: "function", function: { name: "decide", arguments: { decision: "approve" } } },
              ],
            },
          },
          "sec",
          { secret: "sec", runner, approvals, handoffs, setControlUrl: () => {} },
        );
      }
    });

    runner.start("Buy an iPad on Amazon", "phone");
    await runner.idle();

    const end = bus.history().at(-1);
    expect(end).toMatchObject({ type: "task-finished", status: "done", summary: "Verified and ready!" });
  });

  it("allows real https URLs when allowedOrigin is '*' and builds real-web commands", async () => {
    const calls: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      profileDir: "C:\\tmp\\.profile",
      session: "test",
      exec: async (args) => {
        calls.push(args);
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await engine.open("https://www.amazon.com/");
    expect(calls[0]).toContain("https://www.amazon.com/");
    await expect(engine.open("file:///etc/passwd")).rejects.toThrow(/origin/);

    const nav: Step = { action: "navigate", url: "https://www.amazon.com/" };
    expect(buildCommand(nav)).toEqual(["open", "https://www.amazon.com/"]);
    expect(buildCommand({ action: "press", key: "Enter" })).toEqual(["press", "--", "Enter"]);
    expect(buildCommand({ action: "scroll", direction: "down" })).toEqual(["scroll", "down", "1000"]);
  });

  it("carries working memory across loops and keeps context + current page on real-web follow-ups", async () => {
    const engine = new FakeEngine(
      {
        "/": [{ ref: "@e1", role: "link", name: "Showtimes" }],
        "/showtimes": [{ ref: "@e2", role: "button", name: "Dec 18" }],
      },
      { "/|link|Showtimes": "/showtimes" },
      "http://127.0.0.1:4100",
    );
    const openSpy = vi.spyOn(engine, "open");
    const bus = new EventBus();
    const approvals = new Approvals(60_000);
    const handoffs = new Handoffs(60_000);
    const recipes = new MemoryRecipes();

    const seenInputs: { memory?: string; previousTask?: unknown; url: string }[] = [];
    let turn = 0;
    const planner: Planner = {
      async plan(input): Promise<PlanOutput> {
        seenInputs.push({ memory: input.memory, previousTask: input.previousTask, url: input.snapshot.url });
        turn += 1;
        if (turn === 1) {
          return {
            done: false,
            summary: "",
            memory: "Checked Dec 17: full. Next: click Showtimes.",
            steps: [{ action: "click", role: "link", name: "Showtimes" }],
          };
        }
        if (turn === 2) {
          return {
            done: true,
            summary: "Dec 17 was full; ready to check Dec 18.",
            memory: "Checked Dec 17: full. On /showtimes.",
            steps: [],
          };
        }
        return {
          done: true,
          summary: "Found open back-row seats on Dec 18!",
          steps: [],
        };
      },
    };

    const runner = new Runner({
      engine,
      planner,
      approvals,
      handoffs,
      allowRealWeb: true,
      bus,
      recipes,
      shopUrl: "http://127.0.0.1:4100",
      profile: {},
    });

    runner.start("Find back row seats for Avengers: Doomsday", "telegram");
    await runner.idle();
    expect(seenInputs[1].memory).toBe("Checked Dec 17: full. Next: click Showtimes.");

    openSpy.mockClear();
    runner.start("Continue searching", "telegram");
    await runner.idle();
    expect(openSpy).not.toHaveBeenCalled();
    expect(seenInputs[2].url).toContain("/showtimes");
    expect(seenInputs[2].previousTask).toMatchObject({
      goal: "Find back row seats for Avengers: Doomsday",
      memory: "Checked Dec 17: full. On /showtimes.",
    });
  });

  it("annotates duplicate controls with [#N] and resolves them via nth without breaking unique matching", () => {
    const elements = [
      { ref: "@e1", role: "link", name: "BUY TICKETS" },
      { ref: "@e2", role: "link", name: "BUY TICKETS" },
      { ref: "@e3", role: "button", name: "Continue" },
    ];
    const prompt = buildPrompt({
      goal: "Check seats",
      profile: {},
      snapshot: { url: "https://www.fandango.com/search", title: "Fandango", elements },
      done: [],
    });
    expect(prompt).toContain('link "BUY TICKETS" [#1]');
    expect(prompt).toContain('link "BUY TICKETS" [#2]');
    expect(prompt).toContain('button "Continue"');
    expect(prompt).not.toContain('button "Continue" [#1]');

    expect(resolveStep(elements, { action: "click", role: "link", name: "BUY TICKETS" })).toEqual({
      error: 'ambiguous: link "BUY TICKETS"',
    });
    expect(resolveStep(elements, { action: "click", role: "link", name: "BUY TICKETS", nth: 2 })).toEqual({
      ref: "@e2",
    });

    const plan = toPlan({
      done: false,
      summary: "",
      steps: [{ action: "click", role: "link", name: "BUY TICKETS [#2]", value: "", nth: 0 }],
    });
    expect(plan.steps).toEqual([{ action: "click", role: "link", name: "BUY TICKETS", nth: 2 }]);
  });
});
