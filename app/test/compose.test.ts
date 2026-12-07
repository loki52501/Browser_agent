import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmJsonRequest, LlmJsonResponse } from "../src/adapters/llm/Llm";
import type { WebSearchResponse } from "../src/adapters/web/parallel";
import { composeOwnerText, type ComposeDeps, type NamedEntity } from "../src/runner/compose";
import type { NameCorrection } from "../src/model/types";

const CAST_URL = "https://films.example/scene-2026/cast";
const OWNER_WORDS = "I really loved the acting of Surya Nasirya and all the other actors";

const castSearch: WebSearchResponse = {
  results: [
    {
      url: CAST_URL,
      title: "Scene (2026) - Full cast and crew",
      excerpts: ["Directed by Arun Matheswaran. Cast: Suriya as Vikram, Nazriya Nazim as Meera."],
    },
  ],
};

const realCast: NamedEntity[] = [
  { name: "Suriya", role: "actor as Vikram", source: "s1" },
  { name: "Nazriya Nazim", role: "actor as Meera", source: "s1" },
  { name: "Arun Matheswaran", role: "director", source: "s1" },
];

type Draft = { text: string; corrections: NameCorrection[] };

/** A fake model that answers each compose call by its schema, in order, and keeps every request. */
function scriptedLlm(script: {
  entities: NamedEntity[];
  drafts: Draft[];
  unsupported?: Array<Array<{ sentence: string; why: string }>>;
}): LlmAdapter & { requests: LlmJsonRequest[] } {
  const drafts = [...script.drafts];
  const unsupported = [...(script.unsupported ?? [])];
  const requests: LlmJsonRequest[] = [];
  return {
    requests,
    async call() {
      throw new Error("compose makes no tool-loop calls");
    },
    async completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
      requests.push(req);
      const data =
        req.schemaName === "FactSheet"
          ? { entities: script.entities }
          : req.schemaName === "ComposedText"
            ? drafts.shift()
            : { unsupported: unsupported.shift() ?? [] };
      if (data === undefined) throw new Error(`no scripted answer for ${req.schemaName}`);
      return {
        data: data as T,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        durationMs: 1,
        model: "fake",
      };
    },
  };
}

function deps(llm: LlmAdapter, page: string | null = null): ComposeDeps {
  return {
    llm,
    checkModel: "check-model",
    readPage: async () => page,
    search: async () => castSearch,
  };
}

const request = {
  ownerWords: OWNER_WORDS,
  purpose: "Letterboxd review of the film",
  subject: "Scene (2026 film)",
};

const draftPrompts = (llm: { requests: LlmJsonRequest[] }) =>
  llm.requests.filter((r) => r.schemaName === "ComposedText").map((r) => r.prompt);

describe("compose: text written for the owner", () => {
  it("maps a garbled name to the real cast member and reports the correction", async () => {
    const good: Draft = {
      text: "I really loved the acting of Suriya, Nazriya Nazim and all the other actors.",
      corrections: [
        { said: "Surya", used: "Suriya" },
        { said: "Nasirya", used: "Nazriya Nazim" },
      ],
    };
    const llm = scriptedLlm({ entities: realCast, drafts: [good] });

    const { result } = await composeOwnerText(request, deps(llm));

    expect(result.problems).toEqual([]);
    expect(result.text).toBe(good.text);
    expect(result.corrections).toContainEqual({ said: "Nasirya", used: "Nazriya Nazim" });
    const [prompt] = draftPrompts(llm);
    expect(prompt).toContain(OWNER_WORDS);
    expect(prompt).toContain("Nazriya Nazim (actor as Meera)");
  });

  it("asks for a redraft when a changed name is not reported as a correction", async () => {
    const unreported: Draft = {
      text: "I really loved the acting of Suriya, Nazriya Nazim and all the other actors.",
      corrections: [{ said: "Surya", used: "Suriya" }],
    };
    const reported: Draft = { ...unreported, corrections: [...unreported.corrections, { said: "Nasirya", used: "Nazriya Nazim" }] };
    const llm = scriptedLlm({ entities: realCast, drafts: [unreported, reported] });

    const { result, firstProblems } = await composeOwnerText(request, deps(llm));

    expect(firstProblems.join("\n")).toContain("Nazriya Nazim");
    expect(result.problems).toEqual([]);
    expect(result.corrections).toContainEqual({ said: "Nasirya", used: "Nazriya Nazim" });
  });

  it("catches an invented name in the draft and redrafts with the problem fed back", async () => {
    const invented: Draft = {
      text: "I really loved the acting of Suriya, Nazriya Nazim and Kamal Haasan and all the other actors.",
      corrections: [
        { said: "Surya", used: "Suriya" },
        { said: "Nasirya", used: "Nazriya Nazim" },
      ],
    };
    const clean: Draft = { ...invented, text: "I really loved the acting of Suriya, Nazriya Nazim and all the other actors." };
    const llm = scriptedLlm({ entities: realCast, drafts: [invented, clean] });

    const { result, firstProblems } = await composeOwnerText(request, deps(llm));

    expect(firstProblems.join("\n")).toContain("Kamal Haasan");
    expect(draftPrompts(llm)[1]).toContain("Kamal Haasan");
    expect(result.text).toBe(clean.text);
    expect(result.problems).toEqual([]);
  });

  it("returns the problems when the redraft still adds what the owner did not say", async () => {
    const praise: Draft = {
      text: "I really loved the acting of Suriya, Nazriya Nazim and all the other actors. The plot twist was the best of the year.",
      corrections: [
        { said: "Surya", used: "Suriya" },
        { said: "Nasirya", used: "Nazriya Nazim" },
      ],
    };
    const claim = [{ sentence: "The plot twist was the best of the year.", why: "the owner said nothing about the plot" }];
    const llm = scriptedLlm({ entities: realCast, drafts: [praise, praise], unsupported: [claim, claim] });

    const { result } = await composeOwnerText(request, deps(llm));

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("The plot twist was the best of the year.");
  });

  it("drops a cast member the model names but no source contains", async () => {
    const entities: NamedEntity[] = [
      ...realCast,
      { name: "Vijay Sethupathi", role: "actor", source: "s1" },
      { name: "Fahadh Faasil", role: "actor", source: "page" },
    ];
    const asVijay: Draft = {
      text: "I really loved the acting of Suriya, Vijay Sethupathi and all the other actors.",
      corrections: [
        { said: "Surya", used: "Suriya" },
        { said: "Nasirya", used: "Vijay Sethupathi" },
      ],
    };
    const llm = scriptedLlm({ entities, drafts: [asVijay, asVijay] });

    const { facts, result } = await composeOwnerText(request, deps(llm, "Scene (2026). Now showing."));

    expect(facts.entities.map((e) => e.name)).toEqual(["Suriya", "Nazriya Nazim", "Arun Matheswaran"]);
    // The model cites the short id s1; the fact sheet keeps the search result's URL.
    expect(facts.entities.map((e) => e.source)).toEqual([CAST_URL, CAST_URL, CAST_URL]);
    expect(draftPrompts(llm)[0]).not.toContain("Vijay Sethupathi");
    expect(result.problems.join("\n")).toContain("Vijay Sethupathi");
  });
});
