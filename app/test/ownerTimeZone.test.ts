import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { loadConfig } from "../src/config";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";
const MUSEUM_URL = "https://www.musee-orsay.fr/en/visit";
// 01:30 UTC on Wednesday 9 December is 20:30 on Tuesday 8 December in New York.
const CLOCK = new Date("2026-12-09T01:30:00.000Z");

function response(toolUses: LlmToolUse[]): LlmCallResponse {
  return {
    contentBlocks: [],
    text: "",
    toolUses,
    stopReason: "tool_use",
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "claude-opus",
  };
}

const use = (name: string, input: Record<string, unknown>): LlmToolUse => ({ id: randomUUID(), name, input });

const textOf = (req: LlmCallRequest): string => JSON.stringify(req.messages);

describe("the owner's time zone", () => {
  it("gives the lead and the finish check the owner's date, not the server's", async () => {
    const store = new FakeStore();
    const llm = new FakeLlm();
    const web = new FakeWebTools({
      search: () => ({ searchId: "s1", results: [{ url: MUSEUM_URL, title: "Visit", excerpts: ["Hours"] }] }),
      pages: { [MUSEUM_URL]: { title: "Visit", text: "Open Tuesday to Sunday, 9:30 a.m. to 6 p.m. Closed Mondays." } },
    });
    const runner = new TaskRunner({
      store,
      engine: new FakeEngine({ initialUrl: "about:blank", pages: {} }),
      llm,
      shopUrl,
      allowRealWeb: false,
      gate: new DeterministicGate({ shopUrl }),
      webTools: web,
      now: () => CLOCK,
      timeZone: () => "America/New_York",
    });
    llm.queueCall(response([use("reason", { kind: "criteria", text: "Is the museum open today" }), use("read_page", { urls: [MUSEUM_URL], objective: "hours" })]));
    llm.queueCall(async () => {
      const read = (await store.toolCalls.listByTask(taskId)).find((r) => r.toolName === "read_page")!;
      return response([
        use("finish", {
          status: "done",
          summary: "Yes, it is open today until 6 p.m.",
          evidence: [{ criterion: "Is the museum open today", toolCallId: read.id, quote: "Open Tuesday to Sunday" }],
        }),
      ]);
    });
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const started = await runner.submitMessage({ channel: "telegram", text: "Is the Musée d'Orsay open today?" });
    const taskId = (started as { taskId: string }).taskId;
    await runner.waitForIdle();

    const leadTurns = llm.callRequests.filter((r) => r.purpose === "loop");
    expect(leadTurns.length).toBeGreaterThanOrEqual(2);
    for (const turn of leadTurns) {
      expect(textOf(turn)).toContain("Tuesday, 8 December 2026 at 20:30");
      expect(textOf(turn)).toContain("America/New_York");
      expect(textOf(turn)).not.toContain("Wednesday");
    }
    // The cached system prefix stays the same turn to turn.
    expect(leadTurns[1].systemBlocks).toEqual(leadTurns[0].systemBlocks);

    const prompt = llm.jsonRequests[0].prompt;
    const payload = JSON.parse(prompt.slice(prompt.indexOf("{"))) as { now: string };
    expect(payload.now).toContain("Tuesday, 8 December 2026 at 20:30");
    expect(payload.now).toContain("America/New_York");
  });

  it("reads OWNER_TIMEZONE in Intl's spelling, defaults to UTC, and refuses a name Intl does not know", () => {
    const env = { DATABASE_URL: "postgres://x" };
    expect(loadConfig(env).ownerTimeZone).toBe("UTC");
    expect(loadConfig({ ...env, OWNER_TIMEZONE: "america/new_york" }).ownerTimeZone).toBe("America/New_York");
    expect(() => loadConfig({ ...env, OWNER_TIMEZONE: "Mars/Olympus_Mons" })).toThrow(/OWNER_TIMEZONE/);
  });
});
