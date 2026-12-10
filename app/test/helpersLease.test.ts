import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse } from "../src/adapters/llm/Llm";
import { DEFAULT_AGENT_LIMITS, type AgentLimits } from "../src/model/providers";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { FakeEngine, FakeLlm, FakeWebTools } from "./fakes";
import type { ScriptedPage } from "./fakes/engine";

const SITE = "https://flights.example";

function toolCall(name: string, input: Record<string, unknown>, text = ""): LlmCallResponse {
  return {
    contentBlocks: [],
    text,
    toolUses: [{ id: `${name}-${Math.random()}`, name, input }],
    stopReason: "tool_use",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "haiku",
  };
}

/**
 * A helper on a fake clock: every model turn takes `turnMs`, and `next(turn, req)` says what
 * the model does on that turn.
 */
async function runHelper(opts: {
  turnMs: number;
  next: (turn: number, req: LlmCallRequest) => LlmCallResponse;
  pages?: Record<string, ScriptedPage>;
  limits?: Partial<AgentLimits>;
  startUrl?: string;
}) {
  let t = 0;
  const llm = new FakeLlm();
  for (let i = 1; i <= 40; i++) {
    llm.queueCall((req) => {
      t += opts.turnMs;
      return opts.next(i, req);
    });
  }
  const helpers = new ParallelHelperRunner({
    llm,
    gate: new DeterministicGate({}),
    webTools: new FakeWebTools(),
    screenshotDir: "/tmp",
    makeEngine: () => new FakeEngine({ initialUrl: `${SITE}/`, pages: opts.pages ?? { "/results": { title: "Results", elements: [], pageText: "Searching" } } }),
    limits: () => ({ ...DEFAULT_AGENT_LIMITS, helperMaxTurns: 40, ...opts.limits }),
    now: () => t,
  });
  const [report] = await helpers.run({
    taskId: "abcdef1234",
    goal: "flights",
    briefs: [{ brief: "find flights", startUrl: opts.startUrl ?? `${SITE}/results` }],
  });
  return { report, llm, elapsed: () => t };
}

const said = (req: LlmCallRequest, text: string) => JSON.stringify(req.messages).includes(text);

describe("helper lease", () => {
  it("is told to work until done, not how many seconds it has", async () => {
    const { llm } = await runHelper({ turnMs: 1_000, next: () => toolCall("report", { status: "done", report: "ok" }) });
    expect(said(llm.callRequests[0], "Work until done. You are stopped if nothing changes for a minute.")).toBe(true);
    expect(said(llm.callRequests[0], "You have about")).toBe(false);
  });

  it("renews while the turns make progress, well past a minute", async () => {
    const { report, elapsed } = await runHelper({
      turnMs: 30_000,
      next: (turn) =>
        turn < 6 ? toolCall("web_search", { objective: "flights", queries: [`sfo maa ${turn}`] }) : toolCall("report", { status: "done", report: "found" }),
    });
    expect(report).toMatchObject({ status: "done", report: "found", turns: 6 });
    expect(elapsed()).toBe(180_000);
  });

  it("stops as stalled when looking at the same page shows nothing new for a minute, after a last-turn warning", async () => {
    const { report, llm } = await runHelper({ turnMs: 20_000, next: () => toolCall("observe", {}) });
    expect(report.status).toBe("stalled");
    expect(report.report).toContain("nothing changed for a minute");
    // Observe 1 saw the page (progress at 20 s); 2 and 3 saw it again; turn 4 was the last turn.
    expect(report.turns).toBe(4);
    expect(said(llm.callRequests[3], "Time is almost up. Call report now")).toBe(true);
    expect(llm.callRequests[3].tools.map((t) => t.name)).toEqual(["report"]);
    expect(said(llm.callRequests[2], "Time is almost up")).toBe(false);
  });

  it("stops at the ceiling even while it makes progress", async () => {
    const { report, llm } = await runHelper({
      turnMs: 20_000,
      limits: { helperCeilingSeconds: 60 },
      next: (turn) => toolCall("web_search", { objective: "flights", queries: [`q ${turn}`] }),
    });
    expect(report.status).toBe("timeout");
    expect(report.turns).toBe(3);
    // Under 25 s of ceiling left: the third turn may only report.
    expect(llm.callRequests[2].tools.map((t) => t.name)).toEqual(["report"]);
  });

  it("stops at once on a bot check and reports it, with no more turns", async () => {
    const { report, llm } = await runHelper({
      turnMs: 1_000,
      pages: { "/results": { title: "Just a moment...", elements: [], pageText: "Performing security verification. Verify you are human." } },
      next: () => toolCall("observe", {}),
    });
    expect(report).toMatchObject({ status: "blocked", reason: "bot_check", turns: 1 });
    expect(report.report).toContain("Bot check: Complete the bot check / CAPTCHA on flights.example");
    expect(llm.callRequests).toHaveLength(1);
  });

  it("wait_for that sees the page load counts as progress; the observe after it says what is loading", async () => {
    const spinner = { kind: "spinner" as const, detail: "div.progress-loading" };
    const { report, llm } = await runHelper({
      turnMs: 25_000,
      pages: {
        "/results": {
          title: "Results",
          elements: [],
          pageText: "25 flights found",
          loadingSigns: [spinner],
        },
      },
      next: (turn) =>
        turn === 1
          ? toolCall("observe", {})
          : turn === 2
            ? toolCall("wait_for", { text: "flights found" })
            : toolCall("report", { status: "done", report: "25 flights" }),
    });
    expect(report.status).toBe("done");
    expect(said(llm.callRequests[1], "Page still loading: div.progress-loading")).toBe(true);
    expect(said(llm.callRequests[2], 'ready: waited')).toBe(true);
  });
});
