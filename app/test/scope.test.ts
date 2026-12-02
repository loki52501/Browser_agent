import { describe, expect, it } from "vitest";
import { FakeLlm } from "./fakes/llm";
import { classifyScope, SCOPE_SYSTEM_PROMPT } from "../src/runner/scope";

describe("classifyScope", () => {
  it("sends only the owner's text and returns a confident lookup", async () => {
    const llm = new FakeLlm().queueJsonData({ scope: "lookup", confident: true });
    const text = "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley";
    expect(await classifyScope(llm, text, { model: "claude-opus-5-5" })).toEqual({ scope: "lookup", confident: true });
    expect(llm.jsonRequests[0]).toMatchObject({ system: SCOPE_SYSTEM_PROMPT, prompt: text, schemaName: "task_scope", effort: "low", model: "claude-opus-5-5" });
  });

  it("turns an unsure lookup into action", async () => {
    expect(await classifyScope(new FakeLlm().queueJsonData({ scope: "lookup", confident: false }), "Avengers tickets near Berkeley")).toEqual({ scope: "action", confident: false });
  });

  it("falls back to action when the call fails or the answer is malformed", async () => {
    expect((await classifyScope(new FakeLlm().queueJson(new Error("overloaded")), "x")).scope).toBe("action");
    expect((await classifyScope(new FakeLlm().queueJsonData({ scope: "maybe" }), "x")).scope).toBe("action");
  });
});
