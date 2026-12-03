import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { StepOutcome } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeLlm, FakeStore } from "./fakes";

// Real sites only (owner rule): the act primitive driven through the runner, with the real
// engine, its own session and a temporary profile.
const WIKIPEDIA = "https://en.wikipedia.org/wiki/Avengers:_Doomsday";
const FANDANGO = "https://www.fandango.com/";

interface ActResult {
  outcomes: StepOutcome[];
  stoppedReason: string | null;
  needsReinforce: boolean;
  urlAfter: string;
  pageView?: string;
}

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("act primitive on real sites (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-live-"));
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      profileDir,
      session: `act-live-${Date.now()}`,
    });
    await engine.start();
  }, 120_000);

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  async function openTolerant(url: string): Promise<void> {
    try {
      await engine.open(url);
    } catch (err) {
      // fandango.com's load event can take longer than the CLI's 25 s; the page is there by then.
      if (!/timed out|no response came back/i.test(String(err))) throw err;
    }
  }

  /** One task whose model calls act once with `steps`, then gives up; returns the act's result. */
  async function runAct(steps: unknown[]): Promise<{ result: ActResult; text: string }> {
    const store = new FakeStore();
    const llm = new FakeLlm();
    const runner = new TaskRunner({
      store,
      engine,
      llm,
      shopUrl: "https://en.wikipedia.org",
      allowRealWeb: true,
      gate: new DeterministicGate({ shopUrl: "https://en.wikipedia.org" }),
    });
    llm.queueToolCall("act", { steps });
    llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
    llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });
    llm.queueJsonData({ verdict: "met", reason: "ok" });
    const started = await runner.submitMessage({ channel: "terminal", text: "Look something up" });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();
    const act = (await store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "act");
    expect(act, "the act tool call").toBeDefined();
    return { result: act!.resultJson as unknown as ActResult, text: act!.resultText };
  }

  it("wikipedia.org: navigates and clicks across two pages, waits, and ends with the page view", async () => {
    await openTolerant(WIKIPEDIA);
    const link = (await engine.snapshot({ screenshot: "never" })).elements.find(
      (e) => e.role === "link" && /^Marvel (Studios|Comics|Cinematic Universe)$/.test(e.name)
    );
    expect(link, "an article link").toBeDefined();
    await openTolerant("https://en.wikipedia.org/wiki/Main_Page");

    const { result, text } = await runAct([
      { action: "navigate", url: WIKIPEDIA },
      // The article links its studio more than once: the first one.
      { action: "click", role: "link", name: link!.name, nth: 0, expect: { url: "/wiki/Marvel_" } },
    ]);
    expect(result.outcomes.map((o) => o.ok), JSON.stringify(result.outcomes.map((o) => o.line))).toEqual([true, true]);
    expect(result.stoppedReason).toBeNull();
    expect(result.outcomes[0].line).toMatch(/^ok navigate .* → went to https:\/\/en\.wikipedia\.org\/wiki\/Avengers/);
    expect(result.outcomes[1].line).toMatch(/→ went to https:\/\/en\.wikipedia\.org\/wiki\/Marvel_/);
    for (const o of result.outcomes) {
      expect(o.settle?.limitMs).toBe(15_000);
      expect(o.settle?.ms).toBeLessThanOrEqual(15_500);
    }
    expect(result.urlAfter).toContain("/wiki/Marvel_");
    expect(text).toContain("Page now:");
    expect(result.pageView!.split("\n")[0]).toContain("| https://en.wikipedia.org/wiki/Marvel_");
  }, 180_000);

  it("wikipedia.org: a target that is not on the new page stops the list; an unmet expectation asks to reinforce", async () => {
    const missing = await runAct([
      { action: "navigate", url: WIKIPEDIA },
      { action: "click", role: "link", name: "No such link on this page zq" },
      { action: "navigate", url: "https://en.wikipedia.org/wiki/Main_Page" },
    ]);
    expect(missing.result.outcomes.map((o) => o.ok)).toEqual([true, false]);
    expect(missing.result.stoppedReason).toBe('not found: link "No such link on this page zq"');
    expect(await engine.url()).toContain("/wiki/Avengers");

    const unmet = await runAct([
      { action: "navigate", url: WIKIPEDIA, expect: { appears: { role: "button", name: "Select seats" } } },
    ]);
    expect(unmet.result.needsReinforce).toBe(true);
    expect(unmet.text).toContain('button "Select seats" did not appear');
    expect(unmet.text).toContain("call reinforce");
  }, 180_000);

  it("fandango.com: a navigate waits for the page and reports it (and any banner it dismissed)", async () => {
    const { result, text } = await runAct([{ action: "navigate", url: FANDANGO }]);
    const first = result.outcomes[0];
    // The CLI may time out on fandango's slow load event; when it did not, the step is ok.
    if (first.ok) {
      expect(first.line).toMatch(/→ (went to https:\/\/www\.fandango\.com|page changed|no change)/);
      expect(first.settle?.limitMs).toBe(15_000);
    } else {
      expect(first.error).toMatch(/timed out|no response/i);
    }
    expect(await engine.url()).toContain("fandango.com");
    if (/dismissed banner/.test(text)) {
      expect(text).toMatch(/dismissed banner: clicked (button|link) "/);
    }
  }, 180_000);
});
