import { DeterministicGate } from "../src/runner/gate";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmJsonRequest, LlmJsonResponse } from "../src/adapters/llm/Llm";
import { DefaultEpisodeWriter } from "../src/model/memory/episodes";
import { PostTaskLearner } from "../src/model/memory/learning";
import { MemorySafetyFilter } from "../src/model/memory/safetyFilter";
import { ROLE_OF_PURPOSE } from "../src/model/providers";
import type { Snapshot, Step } from "../src/model/types";
import type { Gate } from "../src/runner/Runner";
import { composeOwnerText } from "../src/runner/compose";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { classifyScope } from "../src/runner/scope";
import { seek } from "../src/runner/seek";
import { FakeLlm, FakeStore, FakeWebTools } from "./fakes";

// Each model call names its purpose, so the settings router can pick the role's model.
// The lead's `loop` and `completion_check` are covered in settingsRouting.test.ts.

function json<T>(data: T): LlmJsonResponse<T> {
  return { data, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, durationMs: 1, model: "fake" };
}

describe("model call purposes", () => {
  it("every purpose names a role", () => {
    expect(Object.keys(ROLE_OF_PURPOSE).sort()).toEqual(
      [
        "loop",
        "completion_check",
        "helper.turn",
        "seek.move",
        "compose.entities",
        "compose.write",
        "compose.check",
        "scope",
        "episode.task",
        "episode.conversation",
        "learning",
        "safety_check",
      ].sort(),
    );
  });

  it("scope", async () => {
    const llm = new FakeLlm().queueJsonData({ scope: "lookup", confident: true });
    await classifyScope(llm, "what time is it in Paris");
    expect(llm.jsonRequests.map((r) => r.purpose)).toEqual(["scope"]);
  });

  it("seek.move", async () => {
    const llm = new FakeLlm().queueToolCall("found", { report: "row F free" });
    const engine = {
      snapshot: async () => ({ url: "https://x.test", title: "x", elements: [], pageText: "seats" }) as unknown as Snapshot,
      act: async (steps: Step[]) => steps.map((step) => ({ step, ok: true, ms: 1 })),
    } as unknown as Engine;
    await seek({ llm, model: "m", engine, gateCheck: async () => null, screenshotDir: ".", shotPrefix: "t" }, { goal: "seats" });
    expect(llm.callRequests.map((r) => r.purpose)).toEqual(["seek.move"]);
  });

  it("helper.turn", async () => {
    const llm = new FakeLlm().queueToolCall("report", { status: "done", report: "found" });
    const helpers = new ParallelHelperRunner({
      llm,
      gate: new DeterministicGate({}),
      webTools: new FakeWebTools(),
      screenshotDir: "/tmp",
      makeEngine: () => ({}) as Engine,
    });
    await helpers.run({ taskId: "abcdef1234", goal: "g", briefs: [{ brief: "b", startUrl: "https://x.test" }] });
    expect(llm.callRequests.map((r) => r.purpose)).toEqual(["helper.turn"]);
  });

  it("compose.entities, compose.write, compose.check", async () => {
    const requests: LlmJsonRequest[] = [];
    const llm = {
      call: async () => {
        throw new Error("unused");
      },
      completeJson: async <T,>(req: LlmJsonRequest) => {
        requests.push(req);
        const data =
          req.schemaName === "FactSheet"
            ? { entities: [{ name: "Suriya", role: "actor", source: "s1" }] }
            : req.schemaName === "ComposedText"
              ? { text: "I loved Suriya.", corrections: [] }
              : { unsupported: [] };
        return json(data as T);
      },
    };
    await composeOwnerText(
      { ownerWords: "I loved Suriya", purpose: "review", subject: "a film" },
      {
        llm,
        checkModel: "m",
        readPage: async () => null,
        search: async () => ({ results: [{ url: "https://x.test", title: "Cast", excerpts: ["Cast: Suriya."] }] }),
      },
    );
    expect(requests.map((r) => r.purpose)).toEqual(["compose.entities", "compose.write", "compose.check"]);
  });

  it("episode.task, learning, episode.conversation", async () => {
    const store = new FakeStore();
    const llm = new FakeLlm();
    const conv = await store.conversations.getOrCreateActive("telegram", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "telegram",
      mode: "ai",
      goal: "Check order 42",
      status: "running",
      checkpoint: {
        goal: "Check order 42",
        criteria: [],
        checked: [],
        nextStep: null,
        inflightStep: null,
        inflightScript: null,
        finishRejections: 0,
      } as never,
    });
    await store.tasks.finish(task.id, "done", "Order 42 shipped");

    llm.queueJsonData({ summary: "Checked order 42.", whatWorked: [], whatFailed: [] });
    llm.queueJsonData({ usedEntryIds: [], helpedEntryIds: [], failedEntryIds: [], proposals: [] });
    const episodes = new DefaultEpisodeWriter({ store, completer: llm });
    await new PostTaskLearner({ store, completer: llm, episodeWriter: episodes }).learnFromTask(task.id);

    await store.conversations.close(conv.id);
    llm.queueJsonData({ summary: "Asked about order 42.", whatWorked: [], whatFailed: [] });
    await episodes.writeConversationEpisode(conv.id);

    expect(llm.jsonRequests.map((r) => r.purpose)).toEqual(["episode.task", "learning", "episode.conversation"]);
  });

  it("safety_check", async () => {
    const llm = new FakeLlm().queueJsonData({ kind: "description", reason: "fact" });
    await new MemorySafetyFilter({ completer: llm }).checkText("demo.shop ships in two days.", {});
    expect(llm.jsonRequests.map((r) => r.purpose)).toEqual(["safety_check"]);
  });
});
