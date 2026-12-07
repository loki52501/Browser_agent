import { describe, expect, it } from "vitest";
import type { LlmJsonRequest, LlmJsonResponse } from "../src/adapters/llm/Llm";
import type { TargetFacts } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore } from "./fakes";

const shopUrl = "http://127.0.0.1:4100";
const OWNER_WORDS =
  "I really loved the acting of Surya Nasirya and all the other actors and the music in the second half gave me chills every single time";
const REVIEW =
  "I really loved the acting of Suriya, Nazriya Nazim and all the other actors, and the music in the second half gave me chills every single time.";
const CORRECTIONS = [
  { said: "Surya", used: "Suriya" },
  { said: "Nasirya", used: "Nazriya Nazim" },
];

const publishTarget: TargetFacts = {
  kind: "post_submit",
  formMethod: "post",
  region: "main",
  matchedName: true,
  href: null,
  containerText: "Publish review",
};

/** Answers compose's model calls by schema; every other JSON call says the task is done. */
function answerJson<T>(req: LlmJsonRequest): LlmJsonResponse<T> {
  const data =
    req.schemaName === "FactSheet"
      ? {
          entities: [
            { name: "Suriya", role: "actor as Vikram", source: "page" },
            { name: "Nazriya Nazim", role: "actor as Meera", source: "page" },
          ],
        }
      : req.schemaName === "ComposedText"
        ? { text: REVIEW, corrections: CORRECTIONS }
        : req.schemaName === "Faithfulness"
          ? { unsupported: [] }
          : { verdict: "met", reason: "ok" };
  return {
    data: data as T,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durationMs: 1,
    model: "fake",
  };
}

function setup() {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${shopUrl}/film/scene`,
    pages: {
      "/film/scene": {
        title: "Scene (2026)",
        pageText: "Scene (2026). Cast: Suriya as Vikram, Nazriya Nazim as Meera.",
        elements: [
          { ref: "e1", role: "textbox", name: "Review" },
          { ref: "e2", role: "button", name: "Publish review" },
        ],
      },
    },
    targetFacts: { "Publish review": publishTarget },
    pageFacts: { moneyInPlay: false, moneySignals: [] },
  });
  const llm = new FakeLlm();
  for (let i = 0; i < 10; i += 1) llm.queueJson(answerJson);
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl,
    allowRealWeb: false,
    gate: new DeterministicGate({ shopUrl }),
  });
  return { store, engine, llm, runner };
}

const composeCall = {
  ownerWords: OWNER_WORDS,
  purpose: "Letterboxd review of the film",
  subject: "Scene (2026 film)",
};

async function runTask(ctx: ReturnType<typeof setup>): Promise<string> {
  const started = await ctx.runner.submitMessage({ channel: "telegram", text: "Post my review of Scene" });
  return (started as { taskId: string }).taskId;
}

describe("compose tool in the runner", () => {
  it("returns the text to type and the corrections, and keeps them on the checkpoint", async () => {
    const ctx = setup();
    ctx.llm.queueToolCall("compose", composeCall);
    ctx.llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });

    const taskId = await runTask(ctx);
    await ctx.runner.waitForIdle();

    const compose = (await ctx.store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "compose")!;
    expect(compose.isError).toBe(false);
    expect(compose.resultText).toContain(REVIEW);
    expect(compose.resultText).toContain("Nasirya -> Nazriya Nazim");
    expect(compose.resultText).toContain("finish summary");
    expect((await ctx.store.tasks.get(taskId))?.checkpoint.composed).toEqual({ text: REVIEW, corrections: CORRECTIONS });
  });

  it("refuses a long fill that compose did not write and types the composed text", async () => {
    const ctx = setup();
    const ownText = `${REVIEW.replace("Suriya, Nazriya Nazim", "Surya Nasirya")}`;
    const fill = (value: string) => ({ steps: [{ action: "fill", role: "textbox", name: "Review", value }] });
    ctx.llm.queueToolCall("act", fill(ownText));
    ctx.llm.queueToolCall("compose", composeCall);
    ctx.llm.queueToolCall("act", fill(ownText));
    ctx.llm.queueToolCall("act", fill(REVIEW));
    ctx.llm.queueToolCall("finish", { status: "could_not", summary: "Stopped.", evidence: [] });

    const taskId = await runTask(ctx);
    await ctx.runner.waitForIdle();

    const acts = (await ctx.store.toolCalls.listByTask(taskId)).filter((t) => t.toolName === "act");
    expect(acts.map((a) => a.isError)).toEqual([true, true, false]);
    expect(acts[0].resultText).toContain("call compose");
    const typed = ctx.engine.ran.filter((s) => s.action === "fill").map((s) => (s as { value: string }).value);
    expect(typed).toEqual([REVIEW]);
  });

  it("shows the owner the composed text and the name corrections before publishing", async () => {
    const ctx = setup();
    ctx.llm.queueToolCall("compose", composeCall);
    ctx.llm.queueToolCall("act", {
      steps: [
        { action: "fill", role: "textbox", name: "Review", value: REVIEW },
        { action: "click", role: "button", name: "Publish review" },
      ],
    });

    const taskId = await runTask(ctx);
    const deadline = Date.now() + 3_000;
    while ((await ctx.runner.status()).status !== "waiting_approval") {
      if (Date.now() > deadline) throw new Error("no approval was requested");
      await new Promise((r) => setTimeout(r, 10));
    }

    const [approval] = ctx.store.snapshotState().approvals.filter((a) => a.taskId === taskId);
    expect(approval.summary).toContain("Publish review");
    expect(approval.summary).toContain(REVIEW);
    expect(approval.summary).toContain("Surya -> Suriya");
    expect(approval.summary).toContain("Nasirya -> Nazriya Nazim");
    const [request] = ctx.store.snapshotState().outbox.filter((o) => o.kind === "approval_request");
    expect((request.payload as { summary: string }).summary).toBe(approval.summary);

    await ctx.runner.cancelActive();
    await ctx.runner.waitForIdle();
  });
});
