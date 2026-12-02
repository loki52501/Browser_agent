import { describe, expect, it } from "vitest";
import {
  estimateMemoryTokens,
  TwoStageRetriever,
} from "../src/model/memory/retrieval";
import type { PageSignature } from "../src/model/types";
import { FakeStore } from "./fakes/store";

function makeSignature(overrides: Partial<PageSignature> = {}): PageSignature {
  return {
    site: "fandango.com",
    url: "https://www.fandango.com/checkout",
    pageType: "checkout",
    phase: "pay",
    tags: ["payment_fields", "cookie_banner"],
    goalWords: ["buy", "movie", "tickets"],
    signatureHash: "sig-hash-1",
    ...overrides,
  };
}

async function seedTask(store: FakeStore, id = "task-1"): Promise<string> {
  const conv = await store.conversations.getOrCreateActive("terminal", 6);
  const task = await store.tasks.create({
    id,
    conversationId: conv.id,
    channel: "terminal",
    mode: "ai",
    goal: "Buy movie tickets on fandango.com",
    status: "running",
    checkpoint: {
      goal: "Buy movie tickets on fandango.com",
      criteria: [],
      checked: [],
      next: "checkout",
      inflightStep: null,
      finishRejections: 0,
    },
  });
  return task.id;
}

describe("estimateMemoryTokens", () => {
  it("estimates ~4 chars per token with 0 for empty text", () => {
    expect(estimateMemoryTokens("")).toBe(0);
    expect(estimateMemoryTokens("abcd")).toBe(1);
    expect(estimateMemoryTokens("abcde")).toBe(2);
    expect(estimateMemoryTokens("a".repeat(40))).toBe(10);
  });
});

describe("TwoStageRetriever", () => {
  describe("Stage 1 filtering", () => {
    it("filters knowledge entries by active, site/registrable domain, pageTypes, phases, and requiredTags", async () => {
      const store = new FakeStore();
      const taskId = await seedTask(store);

      const globalRule = await store.knowledge.create({
        type: "rule",
        text: "Never type passwords directly.",
        site: null,
      });

      const exactSiteFact = await store.knowledge.create({
        type: "site_fact",
        text: "Fandango charges a convenience fee at checkout.",
        site: "www.fandango.com",
        pageTypes: ["checkout"],
        phases: ["pay"],
        requiredTags: ["payment_fields"],
      });

      const subdomainMatch = await store.knowledge.create({
        type: "pitfall",
        text: "Subdomain banner blocks submit.",
        site: "tickets.fandango.com",
        requiredTags: ["cookie_banner"],
      });

      const wrongSite = await store.knowledge.create({
        type: "pitfall",
        text: "AMC specific pitfall.",
        site: "amctheatres.com",
      });

      const wrongPageType = await store.knowledge.create({
        type: "site_fact",
        text: "Seat map highest row is back.",
        site: "fandango.com",
        pageTypes: ["seat_map"],
      });

      const wrongPhase = await store.knowledge.create({
        type: "site_fact",
        text: "Compare prices on search page.",
        site: "fandango.com",
        phases: ["compare"],
      });

      const missingRequiredTag = await store.knowledge.create({
        type: "pitfall",
        text: "Modal blocks clicks.",
        site: "fandango.com",
        requiredTags: ["modal_open"],
      });

      const inactiveEntry = await store.knowledge.create({
        type: "rule",
        text: "Old deactivated rule.",
      });
      await store.knowledge.update(
        inactiveEntry.id,
        { active: false },
        "obsolete",
        "system"
      );

      const retriever = new TwoStageRetriever(store);
      const result = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature({ site: "checkout.fandango.com" }),
      });

      const ids = result.items.map((i) => i.itemId);
      expect(ids).toContain(globalRule.id);
      expect(ids).toContain(exactSiteFact.id);
      expect(ids).toContain(subdomainMatch.id);
      expect(ids).not.toContain(wrongSite.id);
      expect(ids).not.toContain(wrongPageType.id);
      expect(ids).not.toContain(wrongPhase.id);
      expect(ids).not.toContain(missingRequiredTag.id);
      expect(ids).not.toContain(inactiveEntry.id);
    });

    it("supports multi-label public suffix registrable domain matching (e.g. co.uk)", async () => {
      const store = new FakeStore();
      const taskId = await seedTask(store);

      const ukMatch = await store.knowledge.create({
        type: "site_fact",
        text: "UK rail checkout needs postcode.",
        site: "tickets.rail.co.uk",
      });
      const ukMismatch = await store.knowledge.create({
        type: "site_fact",
        text: "Different UK domain.",
        site: "other.co.uk",
      });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature({ site: "book.rail.co.uk" }),
      });

      const ids = res.items.map((i) => i.itemId);
      expect(ids).toContain(ukMatch.id);
      expect(ids).not.toContain(ukMismatch.id);
    });

    it("filters skills and persona preferences by active and site/wildcard", async () => {
      const store = new FakeStore();
      const taskId = await seedTask(store);

      const siteSkill = await store.skills.create({
        name: "buy_fandango",
        goalPattern: "buy movie tickets",
        site: "fandango.com",
        parameters: [{ name: "movie", description: "Movie title", required: true }],
        steps: [],
      });
      const globalSkill = await store.skills.create({
        name: "dismiss_cookies",
        goalPattern: "close cookie banner",
        site: "*",
        parameters: [],
        steps: [],
      });
      const otherSiteSkill = await store.skills.create({
        name: "buy_amc",
        goalPattern: "buy movie tickets",
        site: "amctheatres.com",
        parameters: [],
        steps: [],
      });

      const globalPref = await store.persona.createPreference({
        category: "seating",
        preference: "aisle seat",
        site: null,
        observationCount: 1,
      });
      const sitePref = await store.persona.createPreference({
        category: "format",
        preference: "IMAX",
        site: "fandango.com",
        observationCount: 4,
      });
      const otherSitePref = await store.persona.createPreference({
        category: "format",
        preference: "Dolby",
        site: "amctheatres.com",
        observationCount: 3,
      });
      const inactivePref = await store.persona.createPreference({
        category: "seating",
        preference: "front row",
        site: null,
      });
      await store.persona.updatePreference(inactivePref.id, { active: false });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature(),
      });

      const ids = res.items.map((i) => i.itemId);
      expect(ids).toContain(siteSkill.id);
      expect(ids).toContain(globalSkill.id);
      expect(ids).not.toContain(otherSiteSkill.id);
      expect(ids).toContain(globalPref.id);
      expect(ids).toContain(sitePref.id);
      expect(ids).not.toContain(otherSitePref.id);
      expect(ids).not.toContain(inactivePref.id);
    });
  });

  describe("Stage 2 scoring formula", () => {
    it("computes exact score from tagMatch, goalMatch, priority, confidence, recency, and novelty", async () => {
      const now = new Date("2026-12-02T12:00:00.000Z");
      const store = new FakeStore();
      const taskId = await seedTask(store);

      // Set known deterministic weights
      await store.settings.update({
        retrievalWeights: {
          tagMatch: 2.0,
          goalMatch: 3.0,
          confidence: 1.0,
          recency: 0.5,
          novelty: 0.25,
          priorityRule: 5.0,
          priorityPitfall: 4.0,
          prioritySkill: 3.5,
          prioritySiteFact: 3.0,
          priorityPreference: 2.5,
          priorityEpisode: 1.5,
        },
      });

      // Entry 1: pitfall with 2 matched tags, 2/3 goal words matched, confidence 0.8,
      // lastUsedAt 3 days ago, timesRetrieved 4
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      const pitfall = await store.knowledge.create({
        type: "pitfall",
        text: "Dismiss cookie banner before buying movie seats",
        requiredTags: ["cookie_banner"],
        boostTags: ["payment_fields", "modal_open"],
        confidence: 0.8,
      });
      await store.knowledge.recordStats(pitfall.id, {
        retrievedDelta: 4,
        lastUsedAt: threeDaysAgo,
      });

      // Entry 2: never used (recency = 0.5), timesRetrieved = 0 (novelty = 1.0)
      const siteFact = await store.knowledge.create({
        type: "site_fact",
        text: "Check ticket prices",
        confidence: 0.6,
      });

      const retriever = new TwoStageRetriever(store, { now: () => now });
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature({
          tags: ["cookie_banner", "payment_fields"],
          goalWords: ["buy", "movie", "tickets"],
        }),
      });

      const pitfallCand = res.topCandidates.find((c) => c.itemId === pitfall.id)!;
      expect(pitfallCand).toBeDefined();
      expect(pitfallCand.matchedTags).toEqual(["cookie_banner", "payment_fields"]);
      // goalWords: ["buy", "movie", "tickets"] -> "movie" is in text, "buy" & "tickets" are not (text has "buying")
      // So matched = 1/3
      const expectedGoalScore = 1 / 3;
      const expectedRecency = 1 / (1 + 3); // 0.25
      const expectedNovelty = 1 / (1 + 4); // 0.2
      const expectedPitfallScore =
        Math.round(
          (2.0 * 2 +
            3.0 * expectedGoalScore +
            4.0 +
            1.0 * 0.8 +
            0.5 * expectedRecency +
            0.25 * expectedNovelty) *
            1000
        ) / 1000;

      expect(pitfallCand.goalScore).toBeCloseTo(expectedGoalScore, 5);
      expect(pitfallCand.recency).toBeCloseTo(expectedRecency, 5);
      expect(pitfallCand.novelty).toBeCloseTo(expectedNovelty, 5);
      expect(pitfallCand.priority).toBe(4.0);
      expect(pitfallCand.score).toBe(expectedPitfallScore);

      const factCand = res.topCandidates.find((c) => c.itemId === siteFact.id)!;
      expect(factCand.recency).toBe(0.5);
      expect(factCand.novelty).toBe(1.0);
      const expectedFactScore =
        Math.round(
          (2.0 * 0 + 3.0 * (0 / 3) + 3.0 + 1.0 * 0.6 + 0.5 * 0.5 + 0.25 * 1.0) *
            1000
        ) / 1000;
      expect(factCand.score).toBe(expectedFactScore);
    });
  });

  describe("Packing order, formatting, episode cap, and budget cutoff", () => {
    it("packs in exact group order: rule -> pitfall -> skill -> site_fact -> preference -> episode", async () => {
      const store = new FakeStore();
      const conv = await store.conversations.getOrCreateActive("terminal", 6);
      const taskId = await seedTask(store);

      // Even if a pitfall has higher total score than a rule, rule packs first.
      const rule = await store.knowledge.create({
        type: "rule",
        text: "Always verify total before paying.",
        confidence: 0.3,
      });
      const pitfall = await store.knowledge.create({
        type: "pitfall",
        text: "Buy movie tickets popup blocks payment.",
        requiredTags: ["payment_fields"],
        boostTags: ["cookie_banner"],
        confidence: 1.0,
      });
      const skill = await store.skills.create({
        name: "checkout_flow",
        goalPattern: "buy movie tickets",
        site: "fandango.com",
        parameters: [],
        steps: [],
        confidence: 0.9,
      });
      const siteFact = await store.knowledge.create({
        type: "site_fact",
        text: "Seats marked X are unavailable.",
        site: "fandango.com",
      });
      const pref = await store.persona.createPreference({
        category: "seating",
        preference: "middle row",
        observationCount: 2,
      });
      const ep = await store.episodes.create({
        kind: "task",
        conversationId: conv.id,
        taskId: "old-task",
        channel: "terminal",
        goal: "buy movie tickets",
        sites: ["fandango.com"],
        status: "done",
        summary: "Bought two movie tickets smoothly.",
      });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature(),
      });

      expect(res.items.map((i) => i.kind)).toEqual([
        "rule",
        "pitfall",
        "skill",
        "site_fact",
        "preference",
        "episode",
      ]);
      expect(res.items.map((i) => i.itemId)).toEqual([
        rule.id,
        pitfall.id,
        skill.id,
        siteFact.id,
        pref.id,
        ep.id,
      ]);
    });

    it("formats preferences based on observationCount (< 3 vs >= 3)", async () => {
      const store = new FakeStore();
      const taskId = await seedTask(store);

      const suggestion = await store.persona.createPreference({
        category: "seating",
        preference: "aisle seat",
        observationCount: 2,
      });
      const established = await store.persona.createPreference({
        category: "price",
        preference: "cheaper option when ratings are close",
        observationCount: 3,
      });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature(),
      });

      const suggestionItem = res.items.find((i) => i.itemId === suggestion.id)!;
      const establishedItem = res.items.find((i) => i.itemId === established.id)!;
      expect(suggestionItem.text).toBe("Suggestion (ask first): aisle seat");
      expect(establishedItem.text).toBe(
        "Established preference (apply and disclose): cheaper option when ratings are close"
      );
    });

    it("caps packed episodes at 2 and skips oversized items within token budget", async () => {
      const store = new FakeStore();
      const conv = await store.conversations.getOrCreateActive("terminal", 6);
      const taskId = await seedTask(store);

      // Create 4 matching episodes
      for (let i = 1; i <= 4; i++) {
        await store.episodes.create({
          kind: "task",
          conversationId: conv.id,
          taskId: `ep-${i}`,
          channel: "terminal",
          goal: "buy movie tickets",
          sites: ["fandango.com"],
          status: "done",
          summary: `Episode ${i} summary.`,
        });
      }

      const retriever = new TwoStageRetriever(store);
      const largeBudgetRes = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature({ signatureHash: "h-large" }),
        budgetTokens: 2000,
      });
      const packedEpisodes = largeBudgetRes.items.filter(
        (i) => i.kind === "episode"
      );
      expect(packedEpisodes).toHaveLength(2);

      // Now test tight budget: big rule doesn't fit, smaller rule + small fact do fit
      const bigRule = await store.knowledge.create({
        type: "rule",
        text: "BIG RULE: " + "x".repeat(200), // > 50 tokens
        confidence: 1.0,
      });
      const smallRule = await store.knowledge.create({
        type: "rule",
        text: "Small rule.", // 3 tokens
        confidence: 0.4,
      });
      const smallFact = await store.knowledge.create({
        type: "site_fact",
        text: "Small fact.", // 3 tokens
        confidence: 0.8,
      });

      const tightRes = await retriever.retrieveForTurn({
        taskId,
        turn: 2,
        signature: makeSignature({ signatureHash: "h-tight" }),
        budgetTokens: 10,
      });

      expect(tightRes.totalTokens).toBeLessThanOrEqual(10);
      const tightIds = tightRes.items.map((i) => i.itemId);
      expect(tightIds).not.toContain(bigRule.id);
      expect(tightIds).toContain(smallRule.id);
      expect(tightIds).toContain(smallFact.id);
    });
  });

  describe("Signature cache, stats, and retrieval_logs", () => {
    it("reuses packed pick on matching signatureHash for same task without double-counting stats, while logging every turn", async () => {
      const store = new FakeStore();
      const task1 = await seedTask(store, "task-1");
      const task2 = await seedTask(store, "task-2");

      const rule = await store.knowledge.create({
        type: "rule",
        text: "Never skip approval.",
      });
      const skill = await store.skills.create({
        name: "buy_ticket",
        goalPattern: "buy movie tickets",
        site: "fandango.com",
        parameters: [],
        steps: [],
      });

      const retriever = new TwoStageRetriever(store);
      const sig1 = makeSignature({ signatureHash: "hash-A" });

      // Turn 1: cache miss -> increments stats
      const r1 = await retriever.retrieveForTurn({
        taskId: task1,
        turn: 1,
        signature: sig1,
      });
      expect(r1.cacheHit).toBe(false);
      expect((await store.knowledge.get(rule.id))!.timesRetrieved).toBe(1);
      expect((await store.skills.get(skill.id))!.timesRetrieved).toBe(1);

      // Turn 2: same task + same signatureHash -> cache hit, stats unchanged, log appended
      const r2 = await retriever.retrieveForTurn({
        taskId: task1,
        turn: 2,
        signature: sig1,
      });
      expect(r2.cacheHit).toBe(true);
      expect(r2.items.map((i) => i.itemId)).toEqual(r1.items.map((i) => i.itemId));
      expect((await store.knowledge.get(rule.id))!.timesRetrieved).toBe(1);
      expect((await store.skills.get(skill.id))!.timesRetrieved).toBe(1);

      // Different task with same signatureHash -> cache miss
      const rTask2 = await retriever.retrieveForTurn({
        taskId: task2,
        turn: 1,
        signature: sig1,
      });
      expect(rTask2.cacheHit).toBe(false);
      expect((await store.knowledge.get(rule.id))!.timesRetrieved).toBe(2);

      // Turn 3 on task1 with changed signatureHash -> cache miss
      const sig2 = makeSignature({
        signatureHash: "hash-B",
        tags: ["payment_fields", "cookie_banner", "error_banner"],
      });
      const r3 = await retriever.retrieveForTurn({
        taskId: task1,
        turn: 3,
        signature: sig2,
      });
      expect(r3.cacheHit).toBe(false);
      expect((await store.knowledge.get(rule.id))!.timesRetrieved).toBe(3);

      const logsTask1 = await store.retrievalLogs.listByTask(task1);
      expect(logsTask1).toHaveLength(3);
      expect(logsTask1.map((l) => l.turn)).toEqual([1, 2, 3]);
      expect(logsTask1[0].mode).toBe("turn");
      expect(logsTask1[0].packedItemIds).toEqual(r1.items.map((i) => i.itemId));
      expect(logsTask1[0].totalTokens).toBe(r1.totalTokens);
      expect(logsTask1[1].signature.signatureHash).toBe("hash-A");
      expect(logsTask1[2].signature.signatureHash).toBe("hash-B");
    });

    it("caps logged topCandidates at 10 and marks packed candidates accurately", async () => {
      const store = new FakeStore();
      const taskId = await seedTask(store);

      for (let i = 0; i < 14; i++) {
        await store.knowledge.create({
          type: "site_fact",
          text: `Fact number ${i} with enough text to matter.`,
          confidence: 0.5 + i * 0.01,
        });
      }

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.retrieveForTurn({
        taskId,
        turn: 1,
        signature: makeSignature(),
        budgetTokens: 40, // only a few facts will fit
      });

      expect(res.topCandidates).toHaveLength(10);
      const packedIds = new Set(res.items.map((i) => i.itemId));
      for (const cand of res.topCandidates) {
        expect(cand.packed).toBe(packedIds.has(cand.itemId));
      }

      const logs = await store.retrievalLogs.listByTask(taskId);
      expect(logs).toHaveLength(1);
      expect(logs[0].topCandidates).toHaveLength(10);
      expect(logs[0].packedItemIds).toEqual(res.items.map((i) => i.itemId));
    });
  });

  describe("recall", () => {
    it("bypasses Stage 1 tag/site filters and searches both task and conversation episodes plus knowledge, skills, and preferences", async () => {
      const store = new FakeStore();
      const conv = await store.conversations.getOrCreateActive("telegram", 6);
      const taskId = await seedTask(store);

      const taggedPitfall = await store.knowledge.create({
        type: "pitfall",
        text: "Dentist portal requires insurance ID format without dashes.",
        site: "portal.dentist.org",
        pageTypes: ["form"],
        phases: ["fill"],
        requiredTags: ["form_validation_error"],
      });

      const dentistSkill = await store.skills.create({
        name: "book_dentist",
        goalPattern: "schedule dentist appointment",
        site: "portal.dentist.org",
        parameters: [],
        steps: [],
      });

      const dentistPref = await store.persona.createPreference({
        category: "appointments",
        preference: "morning dentist slots",
        site: "portal.dentist.org",
        observationCount: 3,
      });

      const taskEp = await store.episodes.create({
        kind: "task",
        conversationId: conv.id,
        taskId: "prev-dentist-task",
        channel: "telegram",
        goal: "Book dentist appointment",
        sites: ["portal.dentist.org"],
        status: "done",
        summary: "Booked morning dentist cleaning.",
      });

      const convEp = await store.episodes.create({
        kind: "conversation",
        conversationId: conv.id,
        taskId: null,
        channel: "telegram",
        goal: null,
        sites: [],
        status: null,
        summary: "Owner mentioned preferring Dr. Lee for dentist visits.",
      });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.recall({
        taskId,
        turn: 4,
        query: "dentist appointment",
      });

      const ids = res.items.map((i) => i.itemId);
      expect(ids).toContain(taggedPitfall.id);
      expect(ids).toContain(dentistSkill.id);
      expect(ids).toContain(dentistPref.id);
      expect(ids).toContain(taskEp.id);
      expect(ids).toContain(convEp.id);

      const logs = await store.retrievalLogs.listByTask(taskId);
      expect(logs).toHaveLength(1);
      expect(logs[0].mode).toBe("recall");
      expect(logs[0].query).toBe("dentist appointment");
      expect(logs[0].turn).toBe(4);
      expect(logs[0].packedItemIds).toEqual(ids);
    });

    it("does not write retrieval_logs when taskId is omitted", async () => {
      const store = new FakeStore();
      await store.knowledge.create({
        type: "rule",
        text: "Always confirm bookings.",
      });

      const retriever = new TwoStageRetriever(store);
      const res = await retriever.recall({
        query: "confirm bookings",
      });

      expect(res.items.length).toBeGreaterThan(0);
      expect(store.snapshotState().retrievalLogs).toHaveLength(0);
    });
  });
});
