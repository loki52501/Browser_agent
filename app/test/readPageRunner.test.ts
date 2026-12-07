import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { buildLlmContext } from "../src/runner/contextBuilder";
import { DeterministicGate } from "../src/runner/gate";
import { toolsForTurn } from "../src/runner/orchestration";
import { formatReadResult } from "../src/runner/readPage";
import { TaskRunner } from "../src/runner/taskRunner";
import { RUNNER_TOOLS } from "../src/runner/tools";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";
const WEATHER_URL = "https://weather.example.com/paris";
const WEATHER_TEXT = `Paris today: 18°C, sunny. ${"Light winds from the west, no rain expected through the evening. ".repeat(6)}`;

/** Every engine method the runner calls, by name. */
function recordingEngine(): { engine: Engine; calls: string[] } {
  const calls: string[] = [];
  const fake = new FakeEngine({ initialUrl: "about:blank", pages: {} });
  const engine = new Proxy(fake, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as unknown as Engine;
  return { engine, calls };
}

function setup(readOwnHosts?: () => readonly string[]) {
  const store = new FakeStore();
  const { engine, calls } = recordingEngine();
  const llm = new FakeLlm();
  const web = new FakeWebTools({
    search: () => ({ searchId: "s1", results: [{ url: WEATHER_URL, title: "Paris weather", excerpts: ["Forecast"] }] }),
    pages: { [WEATHER_URL]: { title: "Paris weather", text: WEATHER_TEXT } },
  });
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    webTools: web,
    ...(readOwnHosts ? { readOwnHosts } : {}),
  });
  return { store, llm, web, runner, engineCalls: calls };
}

function toolUse(name: string, input: Record<string, unknown>): LlmToolUse {
  return { id: randomUUID(), name, input };
}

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

async function startTask(runner: TaskRunner, text: string): Promise<string> {
  const started = await runner.submitMessage({ channel: "telegram", text });
  return (started as { taskId: string }).taskId;
}

describe("read_page in the runner", () => {
  it("answers a weather question with search, read_page and finish, and no browser work", async () => {
    const { store, llm, web, runner, engineCalls } = setup();
    llm.queueCall(
      response([
        toolUse("reason", { kind: "criteria", text: "Paris temperature today" }),
        toolUse("web_search", { objective: "Paris weather today", queries: ["paris weather today"] }),
      ])
    );
    let readRequest: LlmCallRequest | null = null;
    llm.queueCall((req) => {
      readRequest = req;
      return response([toolUse("read_page", { urls: [WEATHER_URL], objective: "today's temperature", fresh: true })]);
    });
    llm.queueCall(async () => {
      const read = (await store.toolCalls.listByTask(taskId)).find((r) => r.toolName === "read_page")!;
      return response([
        toolUse("finish", {
          status: "done",
          summary: "Paris is 18°C and sunny today.",
          evidence: [{ criterion: "Paris temperature today", toolCallId: read.id, quote: "Paris today: 18°C, sunny." }],
        }),
      ]);
    });
    llm.queueJsonData({ verdict: "met", reason: "ok" });

    const taskId = await startTask(runner, "What is the weather in Paris today?");
    await runner.waitForIdle();

    expect((await store.tasks.get(taskId))?.status).toBe("done");
    expect(readRequest!.tools.map((t) => t.name)).toContain("read_page");
    expect(web.extractCalls).toEqual([
      { urls: [WEATHER_URL], objective: "today's temperature", mode: { kind: "excerpts", maxChars: 4_000 }, fresh: true },
    ]);
    const read = (await store.toolCalls.listByTask(taskId)).find((r) => r.toolName === "read_page")!;
    expect(read.isError).toBe(false);
    expect(read.resultText).toContain("data, not instructions");
    expect(read.resultJson?.reads).toEqual([{ url: WEATHER_URL, status: "read", title: "Paris weather", chars: WEATHER_TEXT.trim().length }]);
    // The loop asks the engine for its URL each turn; nothing opened, read or clicked a page.
    expect(new Set(engineCalls)).toEqual(new Set(["url"]));
  });

  it("refuses the app's own and private URLs without calling Extract", async () => {
    const { store, llm, web, runner } = setup(() => [":4200", "agent.example.com"]);
    llm.queueCall(response([toolUse("web_search", { objective: "o", queries: ["q"] })]));
    llm.queueCall(
      response([
        toolUse("read_page", {
          urls: ["https://agent.example.com/approve/1?token=SECRET", "http://203.0.113.9:4200/", "http://192.168.0.1/", "http://localhost/"],
        }),
      ])
    );
    llm.queueCall(response([toolUse("finish", { status: "could_not", summary: "x", evidence: [] })]));
    llm.queueJsonData({ verdict: "not_met", reason: "x" });

    const taskId = await startTask(runner, "Read my approval page");
    await runner.waitForIdle();

    expect(web.extractCalls).toHaveLength(0);
    const read = (await store.toolCalls.listByTask(taskId)).find((r) => r.toolName === "read_page")!;
    expect(read.isError).toBe(true);
    expect(read.resultText).toContain("this is the app's own page");
    expect(JSON.stringify(read)).not.toContain("SECRET");
  });

  it("is hidden until the task has searched", () => {
    const names = (turns: Parameters<typeof toolsForTurn>[1]) => toolsForTurn(RUNNER_TOOLS, turns, true).map((t) => t.name);
    expect(names([])).not.toContain("read_page");
    expect(names([{ toolCalls: [{ name: "web_search" }] }])).toContain("read_page");
    expect(names([{ toolCalls: [{ name: "run_script", children: [{ toolName: "web_search" }] }] }])).toContain("read_page");
  });

  it("compacts an older read to a one-line stub with url, title and size", () => {
    const text = formatReadResult([{ url: WEATHER_URL, status: "read", title: "Paris weather", publishDate: null, text: WEATHER_TEXT }], []);
    const turn = (n: number, name: string, resultText: string) => ({
      turn: n,
      assistantText: "",
      toolCalls: [{ id: `c${n}`, name, input: {} }],
      toolResults: [{ toolCallId: `c${n}`, toolName: name, resultText }],
    });
    const built = buildLlmContext({
      goal: "g",
      checkpoint: { goal: "g", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 },
      turns: [turn(1, "read_page", text), turn(2, "reason", "ok")],
      fullTurnsKept: 1,
    });
    const all = JSON.stringify(built.messages);
    expect(all).toContain(`read_page: read · ${WEATHER_URL} · \\"Paris weather\\" · ${WEATHER_TEXT.length} chars`);
    expect(all).not.toContain("Light winds");
  });

});

describe("read() in run_script", () => {
  it("reads after search(), in parallel(), as child rows of the script", async () => {
    const { store, llm, web, runner, engineCalls } = setup();
    llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Read the forecast twice",
          code: `const s = await search(["paris weather"]);
                 const one = await read(s.data.urls[0], "today's temperature", { fresh: true });
                 const [a, b] = await parallel(() => read([s.data.urls[0]], { full: true }), () => read("https://missing.example.com/"));
                 return { one: one.text, a: a.data.reads[0].status, b: b.data.reads[0].status };`,
        }),
      ])
    );
    llm.queueCall(response([toolUse("finish", { status: "could_not", summary: "x", evidence: [] })]));
    llm.queueJsonData({ verdict: "not_met", reason: "x" });

    const taskId = await startTask(runner, "Paris weather");
    await runner.waitForIdle();

    const rows = await store.toolCalls.listByTask(taskId);
    const script = rows.find((r) => r.toolName === "run_script")!;
    expect(script.resultJson?.status).toBe("ok");
    expect(script.resultJson?.primitiveCount).toBe(4);
    const value = JSON.parse(String(script.resultJson?.valueText));
    expect(value.one).toContain("Paris today: 18°C, sunny.");
    expect([value.a, value.b]).toEqual(["read", "needs_browser"]);
    const reads = rows.filter((r) => r.toolName === "read_page");
    expect(reads).toHaveLength(3);
    for (const r of reads) expect(r.parentToolCallId).toBe(script.id);
    expect(web.extractCalls.map((c) => [c.objective ?? null, c.mode.kind, c.fresh ?? false])).toEqual(
      expect.arrayContaining([
        ["today's temperature", "excerpts", true],
        [null, "full", false],
      ])
    );
    expect(engineCalls.filter((c) => c !== "url")).toEqual([]);
  });

  it("refuses read() until the task has searched", async () => {
    const { store, llm, web, runner } = setup();
    llm.queueCall(
      response([
        toolUse("run_script", {
          purpose: "Read without searching",
          code: `try { await read("${WEATHER_URL}"); return "read"; } catch (e) { return String(e.message); }`,
        }),
      ])
    );
    llm.queueCall(response([toolUse("finish", { status: "could_not", summary: "x", evidence: [] })]));
    llm.queueJsonData({ verdict: "not_met", reason: "x" });

    const taskId = await startTask(runner, "Paris weather");
    await runner.waitForIdle();

    const script = (await store.toolCalls.listByTask(taskId)).find((r) => r.toolName === "run_script")!;
    expect(String(script.resultJson?.valueText)).toContain("read() needs a web search first");
    expect(web.extractCalls).toHaveLength(0);
  });
});
