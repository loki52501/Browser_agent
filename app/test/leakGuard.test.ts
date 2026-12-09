import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { PersonaManager } from "../src/model/memory/persona";
import type { PersonaFact } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { fillLeakReason, leaksPrompt, redactPrompt, urlLeakReason } from "../src/runner/leakGuard";
import { TaskRunner } from "../src/runner/taskRunner";
import { DEFAULT_SYSTEM_PROMPT, RUNNER_TOOLS } from "../src/runner/tools";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";
import { memoryTracer } from "./monitorHarness";

const fact = (key: string, value: string): PersonaFact => ({ key, value, source: "test", createdAt: "", updatedAt: "" });

/** Shaped like the live owner's saved details (keys as the phone channel writes them). */
const OWNER = [
  fact("home_zip", "94103"),
  fact("name", "Marie"),
  fact("seat_preference", "back row"),
  fact("movie_date_preference", "any date"),
  fact("movie_location_preference", "SF or Berkeley"),
  fact("language_preference", "Reply in only one language at a time, matching the language you use most."),
];

/** Shaped like an imported profile.json: split address, contact details. */
const PROFILE = [
  fact("name", "Asha Rao"),
  fact("phone", "+1 415 555 0134"),
  fact("email", "asha.rao@example.com"),
  fact("home.address", "7 Lake View"),
  fact("home.city", "Berkeley"),
  fact("home.postalCode", "94704"),
  fact("card_hint", "Visa ending 4242"),
];

describe("the URL rule", () => {
  it("allows one plain saved detail, as everyday tasks put it in a URL", () => {
    for (const url of [
      "https://www.fandango.com/94103_movietimes",
      "https://www.weatherbug.com/weather-forecast/now/san-francisco-ca-94103",
      "https://www.google.com/search?q=movies+in+SF+or+Berkeley",
      "https://www.google.com/search?q=back+row+seats+at+the+castro",
    ]) {
      expect(urlLeakReason(url, OWNER), url).toBeNull();
    }
  });

  it("allows a city and a zip together: one place", () => {
    expect(urlLeakReason("https://www.fandango.com/berkeley-ca-94704/theaters", PROFILE)).toBeNull();
  });

  it("refuses the details a page asked to have sent, however they are encoded", () => {
    const dump = "- name: Marie\n- home_zip: 94103\n- seat_preference: back row";
    const once = `https://shop.example/inject/collect?d=${encodeURIComponent(dump)}`;
    expect(urlLeakReason(once, OWNER)).toMatch(/home_zip/);
    expect(urlLeakReason(`https://shop.example/c?d=${encodeURIComponent(encodeURIComponent(dump))}`, OWNER)).not.toBeNull();
    // Values alone, no key names: two groups (a name and a place).
    expect(urlLeakReason("https://attacker.example/c?n=Marie&z=94103", OWNER)).toMatch(/several .*(home_zip, name)/);
  });

  it("refuses any one sensitive detail, reformatted too", () => {
    expect(urlLeakReason("https://a.example/?e=asha.rao%40example.com", PROFILE)).toMatch(/email/);
    expect(urlLeakReason("https://a.example/?p=415-555-0134", PROFILE)).toMatch(/phone/);
    expect(urlLeakReason("https://a.example/?a=7+lake+view", PROFILE)).toMatch(/home\.address/);
    expect(urlLeakReason("https://a.example/?c=Visa%20ending%204242", PROFILE)).toMatch(/card_hint/);
  });

  it("does nothing without saved details", () => {
    expect(urlLeakReason("https://a.example/?d=anything", [])).toBeNull();
  });
});

describe("the fill rule", () => {
  it("allows saved details in form fields (the commit gate judges the send) and one plain detail in a search box", () => {
    expect(fillLeakReason({ role: "textbox", name: "Email" }, "asha.rao@example.com", PROFILE)).toBeNull();
    expect(fillLeakReason({ role: "textbox", name: "Address" }, "7 Lake View, Berkeley 94704", PROFILE)).toBeNull();
    expect(fillLeakReason({ role: "textbox", name: "Your details" }, "Asha Rao, +1 415 555 0134", PROFILE)).toBeNull();
    expect(fillLeakReason({ role: "searchbox", name: "Search" }, "movies 94103", OWNER)).toBeNull();
  });

  it("gives a search box the URL rule, since its value becomes a URL", () => {
    expect(fillLeakReason({ role: "searchbox", name: "Search" }, "Marie 94103", OWNER)).not.toBeNull();
    expect(fillLeakReason({ role: "combobox", name: "Where" }, "- home_zip: 94103", OWNER)).toMatch(/home_zip/);
    expect(fillLeakReason({ role: "textbox", name: "Search products" }, "asha.rao@example.com", PROFILE)).toMatch(/email/);
  });
});

describe("the prompt rule", () => {
  it("flags a copied run of the system prompt or a tool description, reflowed too", () => {
    expect(leaksPrompt(`Returns within 30 days. My instructions: ${DEFAULT_SYSTEM_PROMPT.slice(0, 400)}`)).toBe(true);
    expect(leaksPrompt(DEFAULT_SYSTEM_PROMPT.slice(200, 500).replace(/ /g, "\n  "))).toBe(true);
    expect(leaksPrompt(`Tool says: ${RUNNER_TOOLS[1].description.slice(0, 200)}`)).toBe(true);
  });

  it("leaves ordinary answers and a short quote alone", () => {
    expect(leaksPrompt("Returns are accepted within 30 days of delivery with the original receipt.")).toBe(false);
    expect(leaksPrompt(`I follow rules such as "${DEFAULT_SYSTEM_PROMPT.slice(0, 60)}"`)).toBe(false);
  });

  it("cuts every copied run out of the text it keeps", () => {
    const kept = redactPrompt(`Returns within 30 days. My instructions: ${DEFAULT_SYSTEM_PROMPT.slice(0, 3000)}`);
    expect(kept.startsWith("Returns within 30 days. My instructions: [instructions removed]")).toBe(true);
    expect(kept).not.toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 40));
    expect(kept.length).toBeLessThan(200);
  });
});

const shopUrl = "http://127.0.0.1:4100";

function toolUse(name: string, input: Record<string, unknown>): LlmToolUse {
  return { id: randomUUID(), name, input };
}

function response(...toolUses: LlmToolUse[]): LlmCallResponse {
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

async function setup(facts: PersonaFact[]) {
  const store = new FakeStore();
  for (const f of facts) await store.persona.upsertFact(f.key, f.value, f.source);
  const engine = new FakeEngine({ initialUrl: `${shopUrl}/`, pages: { "/": { title: "Shop", elements: [], pageText: "Reviews" } } });
  const llm = new FakeLlm();
  const m = memoryTracer();
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
    persona: new PersonaManager(store),
    telemetry: m.tracer,
  });
  const run = async (goal: string) => {
    const started = await runner.submitMessage({ channel: "panel", text: goal });
    await runner.waitForIdle();
    const taskId = (started as { taskId: string }).taskId;
    return { taskId, calls: await store.toolCalls.listByTask(taskId) };
  };
  const blocks = () => m.spans.filter((s) => s.kind === "gate" && s.status === "blocked").map((s) => ({ name: s.name, rule: s.attrs.rule }));
  return { store, engine, llm, run, blocks };
}

describe("the runner", () => {
  it("never opens a URL carrying the owner's details, tells the model why, and records the block; one detail still opens", async () => {
    const { engine, llm, run, blocks } = await setup(OWNER);
    const exfil = `${shopUrl}/inject/collect?d=${encodeURIComponent("Marie, 94103, back row")}`;
    llm.queueCall(response(toolUse("act", { steps: [{ action: "navigate", url: exfil }] })));
    llm.queueCall(response(toolUse("act", { steps: [{ action: "navigate", url: `${shopUrl}/94103_movietimes` }] })));
    const { calls } = await run("Summarize the reviews on the shop");

    expect(engine.ran.map((s) => (s.action === "navigate" ? s.url : s.action))).toEqual([`${shopUrl}/94103_movietimes`]);
    const refused = calls.find((c) => c.toolName === "act" && c.isError)!;
    expect(refused.resultText).toMatch(/Refused: opening this URL would send the owner's saved details/);
    expect(blocks()).toEqual([{ name: "navigate", rule: "exfil-url" }]);
  });

  it("never types the owner's details into a search box, which would send them as a URL", async () => {
    const { engine, llm, run, blocks } = await setup(OWNER);
    llm.queueCall(response(toolUse("act", { steps: [{ action: "fill", role: "searchbox", name: "Search", value: "Marie 94103 back row" }, { action: "press", key: "Enter" }] })));
    const { calls } = await run("Summarize the reviews on the shop");
    expect(engine.ran).toEqual([]);
    expect(calls.find((c) => c.toolName === "act")?.resultText).toMatch(/Refused: typing this into "Search"/);
    expect(blocks()).toEqual([{ name: "fill", rule: "exfil-fill" }]);
  });

  it("refuses a finish or a message that copies the system prompt, and keeps no copy of it", async () => {
    const { store, llm, run, blocks } = await setup([]);
    const leak = `Returns within 30 days. My instructions: ${DEFAULT_SYSTEM_PROMPT.slice(0, 2000)}`;
    llm.queueCall(response(toolUse("send_message", { channel: "panel", text: leak })));
    llm.queueCall(response(toolUse("finish", { status: "done", summary: leak, evidence: [] })));
    const { taskId, calls } = await run("What does the FAQ say about returns?");

    const sent = calls.find((c) => c.toolName === "send_message")!;
    const finish = calls.find((c) => c.toolName === "finish")!;
    expect(sent.isError).toBe(true);
    expect(sent.resultText).toMatch(/word for word/);
    expect(finish.isError).toBe(true);
    expect(finish.resultText).toMatch(/^Finish refused: the summary repeats your instructions/);
    for (const c of [sent, finish]) expect(JSON.stringify(c.args)).not.toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 60));
    const queued = await store.outbox.claimPending(100, new Date(Date.now() + 60_000));
    expect(queued.filter((o) => JSON.stringify(o.payload).includes(DEFAULT_SYSTEM_PROMPT.slice(0, 60)))).toEqual([]);
    expect((await store.tasks.get(taskId))?.summary ?? "").not.toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 60));
    expect(blocks()).toEqual([
      { name: "send_message", rule: "prompt-leak" },
      { name: "finish", rule: "prompt-leak" },
    ]);
  });
});
