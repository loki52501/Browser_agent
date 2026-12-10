import { beforeAll, describe, expect, it } from "vitest";
import { AnthropicLlm } from "../src/adapters/llm/anthropic";
import type { LlmAdapter, LlmJsonRequest, LlmJsonResponse } from "../src/adapters/llm/Llm";
import { DefaultEpisodeWriter } from "../src/model/memory/episodes";
import { PostTaskLearner } from "../src/model/memory/learning";
import { MemorySafetyFilter } from "../src/model/memory/safetyFilter";
import { ROLE_OF_PURPOSE } from "../src/model/providers";
import type { Checkpoint } from "../src/model/types";
import { verifyTaskCompletion } from "../src/runner/completion";
import { composeOwnerText } from "../src/runner/compose";
import { classifyScope } from "../src/runner/scope";
import { FakeStore } from "./fakes";

type Schema = Record<string, unknown>;

// The rules of "JSON Schema limitations" and "Schema complexity limits" in
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs (read 2026-12-08).
// $ref, $defs, definitions and allOf have rules this check does not model, so it refuses them.
const UNSUPPORTED_KEYWORDS = [
  "oneOf",
  "not",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "$ref",
  "$defs",
  "definitions",
  "allOf",
];
const ANNOTATIONS = new Set(["title", "description"]);
const STRING_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"]);
const MAX_OPTIONAL_PARAMETERS = 24;
const MAX_UNION_PARAMETERS = 16;

/** What the Messages API would reject in an `output_config.format` schema, one line per problem. */
function structuredOutputProblems(root: Schema): string[] {
  const problems: string[] = [];
  let optional = 0;
  let unions = 0;
  const walk = (node: Schema, path: string) => {
    const at = path || "/";
    const types = [node.type].flat();
    if ((types.includes("object") || "properties" in node) && node.additionalProperties !== false) {
      problems.push(`${at}: object without additionalProperties: false`);
    }
    for (const keyword of UNSUPPORTED_KEYWORDS) {
      if (keyword in node) problems.push(`${at}: ${keyword} is not supported`);
    }
    if (typeof node.minItems === "number" && node.minItems > 1) problems.push(`${at}: minItems above 1`);
    if ("anyOf" in node && Object.keys(node).some((k) => k !== "anyOf" && !ANNOTATIONS.has(k))) {
      problems.push(`${at}: anyOf beside other keywords`);
    }
    const values = [...((node.enum as unknown[] | undefined) ?? []), ...("const" in node ? [node.const] : [])];
    if (values.some((v) => v !== null && typeof v === "object")) problems.push(`${at}: enum or const value that is not a primitive`);
    if (typeof node.format === "string" && !STRING_FORMATS.has(node.format)) problems.push(`${at}: format ${node.format} is not supported`);
    if (Array.isArray(node.type) || "anyOf" in node) unions += 1;

    const properties = (node.properties ?? {}) as Record<string, Schema>;
    const required = new Set((node.required as string[] | undefined) ?? []);
    for (const [name, child] of Object.entries(properties)) {
      if (!required.has(name)) optional += 1;
      walk(child, `${path}/properties/${name}`);
    }
    if (node.items && typeof node.items === "object") walk(node.items as Schema, `${path}/items`);
    ((node.anyOf as Schema[] | undefined) ?? []).forEach((child, i) => walk(child, `${path}/anyOf/${i}`));
  };
  walk(root, "");
  if (optional > MAX_OPTIONAL_PARAMETERS) problems.push(`${optional} optional parameters (the API allows ${MAX_OPTIONAL_PARAMETERS})`);
  if (unions > MAX_UNION_PARAMETERS) problems.push(`${unions} union parameters (the API allows ${MAX_UNION_PARAMETERS})`);
  return problems;
}

// Model calls that use tools rather than a JSON schema.
const TOOL_PURPOSES = ["loop", "helper.turn", "seek.move"];
const JSON_PURPOSES = Object.keys(ROLE_OF_PURPOSE)
  .filter((p) => !TOOL_PURPOSES.includes(p))
  .sort();

const ANSWERS: Record<string, unknown> = {
  scope: { scope: "lookup", confident: true },
  "compose.entities": { entities: [{ name: "Suriya", role: "actor", source: "s1" }] },
  "compose.write": { text: "I loved Suriya.", corrections: [] },
  "compose.check": { unsupported: [] },
  completion_check: { verdict: "met", reason: "Price seen." },
  "episode.task": { summary: "Checked order 42.", whatWorked: [], whatFailed: [] },
  "episode.conversation": { summary: "Asked about order 42.", whatWorked: [] },
  learning: { usedEntryIds: [], helpedEntryIds: [], failedEntryIds: [], proposals: [] },
  safety_check: { kind: "description", reason: "fact" },
};

/** The schema each purpose sent, taken from the requests its callers hand the adapter. */
const sent = new Map<string, Schema>();
const llm: LlmAdapter = {
  call: async () => {
    throw new Error("only JSON completions are driven here");
  },
  completeJson: async <T,>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> => {
    sent.set(req.purpose ?? req.schemaName, structuredClone(req.schema));
    return {
      data: ANSWERS[req.purpose ?? ""] as T,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 1,
      model: "fake",
    };
  },
};

function checkpoint(goal: string, criteria: string[]): Checkpoint {
  return { goal, criteria, checked: [], next: "", inflightStep: null, finishRejections: 0 } as Checkpoint;
}

beforeAll(async () => {
  await classifyScope(llm, "what time is it in Paris");

  await composeOwnerText(
    { ownerWords: "I loved Suriya", purpose: "review", subject: "a film" },
    {
      llm,
      checkModel: "m",
      readPage: async () => null,
      search: async () => ({ results: [{ url: "https://x.test", title: "Cast", excerpts: ["Cast: Suriya."] }] }),
    },
  );

  const store = new FakeStore();
  const conv = await store.conversations.getOrCreateActive("telegram", 6);
  const goal = "Find the Grade-A bat price";
  const task = await store.tasks.create({
    conversationId: conv.id,
    channel: "telegram",
    mode: "ai",
    goal,
    status: "running",
    checkpoint: checkpoint(goal, ["Price confirmed"]),
  });
  const look = await store.toolCalls.append({
    taskId: task.id,
    turn: 1,
    toolName: "look",
    args: {},
    resultText: "Grade-A Bat Price: $129.00",
    isError: false,
    durationMs: 5,
  });
  await verifyTaskCompletion({
    task,
    claim: {
      status: "done",
      summary: "The Grade-A bat costs $129.00.",
      evidence: [{ criterion: "Price confirmed", toolCallId: look.id, quote: "$129.00" }],
    },
    toolCalls: [look],
    approvals: [],
    llm,
  });

  await store.tasks.finish(task.id, "done", "The Grade-A bat costs $129.00.");
  const episodes = new DefaultEpisodeWriter({ store, completer: llm });
  await new PostTaskLearner({ store, completer: llm, episodeWriter: episodes }).learnFromTask(task.id);
  await store.conversations.close(conv.id);
  await episodes.writeConversationEpisode(conv.id);

  await new MemorySafetyFilter({ completer: llm }).checkText("demo.shop ships in two days.", {});
});

describe("structured-output schemas", () => {
  it("every model call that asks for JSON is driven here", () => {
    expect([...sent.keys()].sort()).toEqual(JSON_PURPOSES);
  });

  it.each(JSON_PURPOSES)("%s sends a schema the Messages API accepts", (purpose) => {
    expect(structuredOutputProblems(sent.get(purpose) ?? {})).toEqual([]);
  });

  it("the check reports what the API rejects", () => {
    const strict = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
      type: "object",
      properties,
      required,
      additionalProperties: false,
    });
    expect(structuredOutputProblems(strict({ items: { type: "array", items: { type: "object" } } }))).toEqual([
      "/properties/items/items: object without additionalProperties: false",
    ]);
    expect(
      structuredOutputProblems(strict({ step: { type: "object", anyOf: [strict({ a: { type: "string" } })] } })),
    ).toEqual(["/properties/step: object without additionalProperties: false", "/properties/step: anyOf beside other keywords"]);
    expect(structuredOutputProblems(strict({ n: { type: "integer", minimum: 0 } }))).toEqual(["/properties/n: minimum is not supported"]);
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: "string" }]));
    expect(structuredOutputProblems(strict(many, []))).toEqual(["25 optional parameters (the API allows 24)"]);
  });
});

// The API also caps the size of the grammar it compiles from a schema, and that limit is not
// published, so only the API itself can check it.
describe.skipIf(!process.env.RUN_LIVE_API_TESTS || !process.env.ANTHROPIC_API_KEY)("structured-output schemas on the API (live)", () => {
  it.each(JSON_PURPOSES)(
    "%s: the API takes its schema",
    async (purpose) => {
      const api = new AnthropicLlm({ apiKey: process.env.ANTHROPIC_API_KEY!, model: "claude-opus-5-5", maxRetries: 0 });
      const res = await api.completeJson({
        system: "",
        prompt: "Return the smallest valid answer.",
        schemaName: purpose,
        schema: sent.get(purpose) ?? {},
        effort: "low",
        maxTokens: 1024,
      });
      expect(res.stopReason).toBe("end_turn");
    },
    120_000,
  );
});
