import { createHash } from "node:crypto";
import type { Store } from "../store/Store";
import type {
  AppSettings,
  EpisodeRecord,
  KnowledgeEntry,
  PackedMemoryItem,
  PageSignature,
  PersonaPreference,
  RetrievalCandidateScore,
  RetrievalItemKind,
  RetrievalResult,
  RetrievalWeights,
  SignatureTag,
  SkillRecord,
} from "../types";
import type {
  RecallQueryInput,
  Retriever,
  TurnRetrievalInput,
} from "./Memory";

/** Group packing order specified by §8.4 of the design spec. */
export const PACK_GROUP_ORDER: readonly RetrievalItemKind[] = [
  "rule",
  "pitfall",
  "skill",
  "site_fact",
  "preference",
  "episode",
] as const;

const MAX_PACKED_EPISODES = 2;
const MAX_LOGGED_CANDIDATES = 10;
const EPISODE_FETCH_LIMIT = 10;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

const TWO_LEVEL_PUBLIC_SECOND_LABELS = new Set([
  "co",
  "com",
  "org",
  "net",
  "gov",
  "edu",
  "ac",
]);

/** Estimates token cost for a formatted memory snippet (~4 chars per token). */
export function estimateMemoryTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

function tokenizeText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function uniqueTokens(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const word of words) {
    for (const token of tokenizeText(word)) {
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  }
  return out;
}

function extractHostname(siteOrUrl: string): string {
  const trimmed = siteOrUrl.trim().toLowerCase();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed === "*" || trimmed === "global") {
    return trimmed;
  }

  let host = trimmed;
  if (trimmed.includes("://")) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      host = trimmed.split("://")[1]?.split("/")[0] ?? trimmed;
    }
  } else {
    host = trimmed.split("/")[0] ?? trimmed;
  }

  host = host.split(":")[0] ?? host;
  if (host.startsWith("www.")) {
    host = host.slice(4);
  }
  return host;
}

function getRegistrableDomain(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) {
    return host;
  }
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (
    last.length === 2 &&
    TWO_LEVEL_PUBLIC_SECOND_LABELS.has(secondLast) &&
    parts.length >= 3
  ) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function siteMatches(
  entrySite: string | null | undefined,
  targetSite: string
): boolean {
  if (entrySite === null || entrySite === undefined) {
    return true;
  }
  const trimmedEntry = entrySite.trim();
  if (trimmedEntry.length === 0 || trimmedEntry === "*" || trimmedEntry.toLowerCase() === "global") {
    return true;
  }

  const normEntry = extractHostname(trimmedEntry);
  const normTarget = extractHostname(targetSite);
  if (normEntry.length === 0) {
    return true;
  }
  if (normTarget.length === 0) {
    return false;
  }
  if (normEntry === normTarget) {
    return true;
  }
  if (getRegistrableDomain(normEntry) === getRegistrableDomain(normTarget)) {
    return true;
  }
  return normTarget.endsWith(`.${normEntry}`);
}

function computeGoalScore(queryTokens: readonly string[], text: string): number {
  if (queryTokens.length === 0) {
    return 0;
  }
  const itemTokenSet = new Set(tokenizeText(text));
  if (itemTokenSet.size === 0) {
    return 0;
  }
  let matched = 0;
  for (const token of queryTokens) {
    if (itemTokenSet.has(token)) {
      matched += 1;
    }
  }
  return matched / queryTokens.length;
}

function computeRecencyScore(lastUsedAt: string | null, nowMs: number): number {
  if (!lastUsedAt) {
    return 0.5;
  }
  const parsed = Date.parse(lastUsedAt);
  if (!Number.isFinite(parsed)) {
    return 0.5;
  }
  const daysSince = Math.max(0, (nowMs - parsed) / MS_PER_DAY);
  return 1 / (1 + daysSince);
}

function priorityForKind(
  kind: RetrievalItemKind,
  weights: RetrievalWeights
): number {
  switch (kind) {
    case "rule":
      return weights.priorityRule;
    case "pitfall":
      return weights.priorityPitfall;
    case "skill":
      return weights.prioritySkill;
    case "site_fact":
      return weights.prioritySiteFact;
    case "preference":
      return weights.priorityPreference;
    case "episode":
      return weights.priorityEpisode;
  }
}

function formatSkillText(skill: SkillRecord): string {
  const paramList =
    skill.parameters.length > 0
      ? ` | params: ${skill.parameters
          .map((p) => `${p.name}${p.required ? "*" : ""}: ${p.description}`)
          .join(", ")}`
      : "";
  return `Skill "${skill.name}" (id: ${skill.id}, site: ${skill.site}): ${skill.goalPattern}${paramList}`;
}

function formatPreferenceText(pref: PersonaPreference): string {
  if (pref.observationCount < 3) {
    return `Suggestion (ask first): ${pref.preference}`;
  }
  return `Established preference (apply and disclose): ${pref.preference}`;
}

function formatEpisodeText(ep: EpisodeRecord): string {
  const datePart = ep.createdAt.slice(0, 10);
  const sitePart = ep.sites.length > 0 ? `, ${ep.sites.join(",")}` : "";
  const goalPart = ep.goal ? `${ep.goal} — ` : "";
  const workedPart =
    ep.whatWorked.length > 0 ? ` [worked: ${ep.whatWorked.join("; ")}]` : "";
  const failedPart =
    ep.whatFailed.length > 0 ? ` [failed: ${ep.whatFailed.join("; ")}]` : "";
  return `Past ${ep.kind} (${datePart}${sitePart}): ${goalPart}${ep.summary}${workedPart}${failedPart}`;
}

function episodeConfidence(ep: EpisodeRecord): number {
  if (ep.status === "done") {
    return 1.0;
  }
  if (ep.status === "failed" || ep.status === "could_not") {
    return 0.5;
  }
  return 0.7;
}

function buildRecallSignature(query: string, queryWords: string[]): PageSignature {
  const signatureHash = createHash("sha256")
    .update(`recall:${query}`)
    .digest("hex")
    .slice(0, 16);
  return {
    site: "",
    url: "",
    pageType: "other",
    phase: "find",
    tags: [],
    goalWords: queryWords,
    signatureHash,
  };
}

interface ScoredCandidate {
  candidate: RetrievalCandidateScore;
  packedItem: PackedMemoryItem;
  sourceKind: "knowledge" | "skill" | "preference" | "episode";
}

interface CachedTurnRetrieval {
  signatureHash: string;
  budgetTokens: number;
  result: RetrievalResult;
}

/** Optional construction hooks for `TwoStageRetriever`. */
export interface TwoStageRetrieverOptions {
  now?: () => Date;
}

/**
 * Chess-style two-stage (filter, score) memory retriever with group-ordered
 * budget packing, per-task signature caching, `recall`, and audit logging.
 */
export class TwoStageRetriever implements Retriever {
  private readonly now: () => Date;
  private readonly turnCache = new Map<string, CachedTurnRetrieval>();

  constructor(
    private readonly store: Store,
    options?: TwoStageRetrieverOptions
  ) {
    this.now = options?.now ?? (() => new Date());
  }

  async retrieveForTurn(input: TurnRetrievalInput): Promise<RetrievalResult> {
    const settings = await this.store.settings.get();
    const budgetTokens = input.budgetTokens ?? settings.retrievalTokenBudget;

    const cached = this.turnCache.get(input.taskId);
    if (
      cached &&
      cached.signatureHash === input.signature.signatureHash &&
      cached.budgetTokens === budgetTokens
    ) {
      const cachedItems = structuredClone(cached.result.items);
      const cachedTop = structuredClone(cached.result.topCandidates);
      await this.store.retrievalLogs.append({
        taskId: input.taskId,
        turn: input.turn,
        mode: "turn",
        query: null,
        signature: input.signature,
        topCandidates: cachedTop,
        packedItemIds: cachedItems.map((item) => item.itemId),
        totalTokens: cached.result.totalTokens,
      });
      return {
        signature: input.signature,
        items: cachedItems,
        topCandidates: cachedTop,
        totalTokens: cached.result.totalTokens,
        cacheHit: true,
      };
    }

    const goalTokens = uniqueTokens(input.signature.goalWords);
    const goalQuery = goalTokens.join(" ");

    const [knowledgeList, skillList, preferenceList, episodes] =
      await Promise.all([
        this.store.knowledge.listActive(),
        this.store.skills.listActive(),
        this.store.persona.listPreferences(),
        this.fetchEpisodes(goalQuery, false),
      ]);

    const filteredKnowledge = knowledgeList.filter((entry) =>
      this.passesKnowledgeFilter(entry, input.signature)
    );
    const filteredSkills = skillList.filter(
      (skill) => skill.active && siteMatches(skill.site, input.signature.site)
    );
    const filteredPreferences = preferenceList.filter(
      (pref) => pref.active && siteMatches(pref.site, input.signature.site)
    );
    const filteredEpisodes = episodes.filter(
      (ep) => ep.summary.trim().length > 0
    );

    const scored = this.scoreAll(
      {
        knowledge: filteredKnowledge,
        skills: filteredSkills,
        preferences: filteredPreferences,
        episodes: filteredEpisodes,
      },
      goalTokens,
      input.signature.tags,
      settings
    );

    const { items, totalTokens, topCandidates } = this.packCandidates(
      scored,
      budgetTokens
    );

    await this.recordRetrievalStats(items);

    await this.store.retrievalLogs.append({
      taskId: input.taskId,
      turn: input.turn,
      mode: "turn",
      query: null,
      signature: input.signature,
      topCandidates,
      packedItemIds: items.map((item) => item.itemId),
      totalTokens,
    });

    const result: RetrievalResult = {
      signature: input.signature,
      items,
      topCandidates,
      totalTokens,
      cacheHit: false,
    };

    this.turnCache.set(input.taskId, {
      signatureHash: input.signature.signatureHash,
      budgetTokens,
      result: structuredClone(result),
    });

    return result;
  }

  async recall(input: RecallQueryInput): Promise<RetrievalResult> {
    const settings = await this.store.settings.get();
    const budgetTokens = input.budgetTokens ?? settings.retrievalTokenBudget;
    const queryWords = uniqueTokens([input.query]);
    const signature = buildRecallSignature(input.query, queryWords);

    const [knowledgeList, skillList, preferenceList, episodes] =
      await Promise.all([
        this.store.knowledge.listActive(),
        this.store.skills.listActive(),
        this.store.persona.listPreferences(),
        this.fetchEpisodes(input.query, true),
      ]);

    // Recall runs without the Stage 1 tag/site/pageType/phase filters (§8.4).
    const activeKnowledge = knowledgeList.filter((entry) => entry.active);
    const activeSkills = skillList.filter((skill) => skill.active);
    const activePreferences = preferenceList.filter((pref) => pref.active);
    const activeEpisodes = episodes.filter((ep) => ep.summary.trim().length > 0);

    const scored = this.scoreAll(
      {
        knowledge: activeKnowledge,
        skills: activeSkills,
        preferences: activePreferences,
        episodes: activeEpisodes,
      },
      queryWords,
      [],
      settings
    );

    const { items, totalTokens, topCandidates } = this.packCandidates(
      scored,
      budgetTokens
    );

    if (input.taskId) {
      await this.store.retrievalLogs.append({
        taskId: input.taskId,
        turn: input.turn ?? 0,
        mode: "recall",
        query: input.query,
        signature,
        topCandidates,
        packedItemIds: items.map((item) => item.itemId),
        totalTokens,
      });
    }

    return {
      signature,
      items,
      topCandidates,
      totalTokens,
      cacheHit: false,
    };
  }

  private passesKnowledgeFilter(
    entry: KnowledgeEntry,
    signature: PageSignature
  ): boolean {
    if (!entry.active) {
      return false;
    }
    if (!siteMatches(entry.site, signature.site)) {
      return false;
    }
    if (
      entry.pageTypes.length > 0 &&
      !entry.pageTypes.includes(signature.pageType)
    ) {
      return false;
    }
    if (entry.phases.length > 0 && !entry.phases.includes(signature.phase)) {
      return false;
    }
    if (entry.requiredTags.length > 0) {
      const sigTags = new Set(signature.tags);
      const hasRequired = entry.requiredTags.some((tag) => sigTags.has(tag));
      if (!hasRequired) {
        return false;
      }
    }
    return true;
  }

  private async fetchEpisodes(
    query: string,
    requireQueryMatchInFallback: boolean
  ): Promise<EpisodeRecord[]> {
    const trimmed = query.trim();
    const searched = (
      trimmed.length > 0
        ? await this.store.episodes.search(trimmed, undefined, EPISODE_FETCH_LIMIT)
        : []
    ).filter(isLiveEpisode);

    if (searched.length >= EPISODE_FETCH_LIMIT) {
      return searched;
    }

    const recent = (await this.store.episodes.listRecent(EPISODE_FETCH_LIMIT)).filter(isLiveEpisode);
    const seenIds = new Set(searched.map((ep) => ep.id));
    const queryTokens = uniqueTokens([trimmed]);
    const merged = [...searched];
    for (const ep of recent) {
      if (seenIds.has(ep.id)) {
        continue;
      }
      if (requireQueryMatchInFallback && queryTokens.length > 0) {
        const text = [
          ep.goal ?? "",
          ep.summary,
          ...ep.sites,
          ...ep.whatWorked,
          ...ep.whatFailed,
          ep.ownerFeedback ?? "",
        ].join(" ");
        if (computeGoalScore(queryTokens, text) === 0) {
          continue;
        }
      }
      seenIds.add(ep.id);
      merged.push(ep);
    }
    return merged;
  }

  private scoreAll(
    candidates: {
      knowledge: KnowledgeEntry[];
      skills: SkillRecord[];
      preferences: PersonaPreference[];
      episodes: EpisodeRecord[];
    },
    queryTokens: readonly string[],
    signatureTags: readonly SignatureTag[],
    settings: AppSettings
  ): ScoredCandidate[] {
    const nowMs = this.now().getTime();
    const w = settings.retrievalWeights;
    const sigTagSet = new Set(signatureTags);
    const scored: ScoredCandidate[] = [];

    for (const entry of candidates.knowledge) {
      const tagPool = new Set<SignatureTag>([
        ...entry.requiredTags,
        ...entry.boostTags,
      ]);
      const matchedTags = Array.from(tagPool)
        .filter((tag) => sigTagSet.has(tag))
        .sort();
      const textForGoal = entry.site
        ? `${entry.text} ${entry.site}`
        : entry.text;
      const goalScore = computeGoalScore(queryTokens, textForGoal);
      const recency = computeRecencyScore(entry.lastUsedAt, nowMs);
      const novelty = 1 / (1 + entry.timesRetrieved);
      const priority = priorityForKind(entry.type, w);
      const score = this.computeScore(w, {
        matchedTagCount: matchedTags.length,
        goalScore,
        priority,
        confidence: entry.confidence,
        recency,
        novelty,
      });
      const estimatedTokens = estimateMemoryTokens(entry.text);

      scored.push({
        sourceKind: "knowledge",
        candidate: {
          itemId: entry.id,
          kind: entry.type,
          titleOrText: entry.text,
          score,
          matchedTags,
          goalScore,
          confidence: entry.confidence,
          recency,
          novelty,
          priority,
          estimatedTokens,
          packed: false,
        },
        packedItem: {
          itemId: entry.id,
          kind: entry.type,
          text: entry.text,
          score,
          estimatedTokens,
          meta: {
            site: entry.site,
            confidence: entry.confidence,
          },
        },
      });
    }

    for (const skill of candidates.skills) {
      const textForGoal = [
        skill.name,
        skill.goalPattern,
        skill.site,
        ...skill.parameters.map((p) => `${p.name} ${p.description}`),
      ].join(" ");
      const goalScore = computeGoalScore(queryTokens, textForGoal);
      const recency = computeRecencyScore(skill.lastUsedAt, nowMs);
      const novelty = 1 / (1 + skill.timesRetrieved);
      const priority = priorityForKind("skill", w);
      const score = this.computeScore(w, {
        matchedTagCount: 0,
        goalScore,
        priority,
        confidence: skill.confidence,
        recency,
        novelty,
      });
      const formattedText = formatSkillText(skill);
      const estimatedTokens = estimateMemoryTokens(formattedText);

      scored.push({
        sourceKind: "skill",
        candidate: {
          itemId: skill.id,
          kind: "skill",
          titleOrText: formattedText,
          score,
          matchedTags: [],
          goalScore,
          confidence: skill.confidence,
          recency,
          novelty,
          priority,
          estimatedTokens,
          packed: false,
        },
        packedItem: {
          itemId: skill.id,
          kind: "skill",
          text: formattedText,
          score,
          estimatedTokens,
          meta: {
            skillId: skill.id,
            name: skill.name,
            site: skill.site,
            parameters: skill.parameters,
          },
        },
      });
    }

    for (const pref of candidates.preferences) {
      const textForGoal = `${pref.category} ${pref.preference} ${pref.site ?? ""}`;
      const goalScore = computeGoalScore(queryTokens, textForGoal);
      const recency = computeRecencyScore(pref.lastSeenAt, nowMs);
      const novelty = 1;
      const priority = priorityForKind("preference", w);
      const score = this.computeScore(w, {
        matchedTagCount: 0,
        goalScore,
        priority,
        confidence: pref.confidence,
        recency,
        novelty,
      });
      const formattedText = formatPreferenceText(pref);
      const estimatedTokens = estimateMemoryTokens(formattedText);

      scored.push({
        sourceKind: "preference",
        candidate: {
          itemId: pref.id,
          kind: "preference",
          titleOrText: formattedText,
          score,
          matchedTags: [],
          goalScore,
          confidence: pref.confidence,
          recency,
          novelty,
          priority,
          estimatedTokens,
          packed: false,
        },
        packedItem: {
          itemId: pref.id,
          kind: "preference",
          text: formattedText,
          score,
          estimatedTokens,
          meta: {
            category: pref.category,
            observationCount: pref.observationCount,
            site: pref.site,
          },
        },
      });
    }

    for (const ep of candidates.episodes) {
      const textForGoal = [
        ep.goal ?? "",
        ep.summary,
        ...ep.sites,
        ...ep.whatWorked,
        ...ep.whatFailed,
        ep.ownerFeedback ?? "",
      ].join(" ");
      const goalScore = computeGoalScore(queryTokens, textForGoal);
      const confidence = episodeConfidence(ep);
      const recency = computeRecencyScore(ep.createdAt, nowMs);
      const novelty = 1;
      const priority = priorityForKind("episode", w);
      const score = this.computeScore(w, {
        matchedTagCount: 0,
        goalScore,
        priority,
        confidence,
        recency,
        novelty,
      });
      const formattedText = formatEpisodeText(ep);
      const estimatedTokens = estimateMemoryTokens(formattedText);

      scored.push({
        sourceKind: "episode",
        candidate: {
          itemId: ep.id,
          kind: "episode",
          titleOrText: formattedText,
          score,
          matchedTags: [],
          goalScore,
          confidence,
          recency,
          novelty,
          priority,
          estimatedTokens,
          packed: false,
        },
        packedItem: {
          itemId: ep.id,
          kind: "episode",
          text: formattedText,
          score,
          estimatedTokens,
          meta: {
            episodeId: ep.id,
            episodeKind: ep.kind,
            conversationId: ep.conversationId,
            taskId: ep.taskId,
          },
        },
      });
    }

    scored.sort(
      (a, b) =>
        b.candidate.score - a.candidate.score ||
        a.candidate.itemId.localeCompare(b.candidate.itemId)
    );

    return scored;
  }

  private computeScore(
    w: RetrievalWeights,
    terms: {
      matchedTagCount: number;
      goalScore: number;
      priority: number;
      confidence: number;
      recency: number;
      novelty: number;
    }
  ): number {
    const raw =
      w.tagMatch * terms.matchedTagCount +
      w.goalMatch * terms.goalScore +
      terms.priority +
      w.confidence * terms.confidence +
      w.recency * terms.recency +
      w.novelty * terms.novelty;
    return Math.round(raw * 1000) / 1000;
  }

  private packCandidates(
    ranked: ScoredCandidate[],
    budgetTokens: number
  ): {
    items: PackedMemoryItem[];
    totalTokens: number;
    topCandidates: RetrievalCandidateScore[];
  } {
    const items: PackedMemoryItem[] = [];
    const packedIds = new Set<string>();
    let usedTokens = 0;
    let packedEpisodes = 0;

    for (const groupKind of PACK_GROUP_ORDER) {
      for (const entry of ranked) {
        if (entry.candidate.kind !== groupKind) {
          continue;
        }
        if (groupKind === "episode" && packedEpisodes >= MAX_PACKED_EPISODES) {
          break;
        }
        const cost = entry.packedItem.estimatedTokens;
        if (usedTokens + cost > budgetTokens) {
          continue;
        }
        items.push(entry.packedItem);
        packedIds.add(entry.candidate.itemId);
        usedTokens += cost;
        if (groupKind === "episode") {
          packedEpisodes += 1;
        }
      }
    }

    for (const entry of ranked) {
      if (packedIds.has(entry.candidate.itemId)) {
        entry.candidate.packed = true;
      }
    }

    const topCandidates = ranked
      .slice(0, MAX_LOGGED_CANDIDATES)
      .map((entry) => entry.candidate);

    return { items, totalTokens: usedTokens, topCandidates };
  }

  private async recordRetrievalStats(items: readonly PackedMemoryItem[]): Promise<void> {
    for (const item of items) {
      if (
        item.kind === "rule" ||
        item.kind === "pitfall" ||
        item.kind === "site_fact"
      ) {
        await this.store.knowledge.recordStats(item.itemId, {
          retrievedDelta: 1,
        });
      } else if (item.kind === "skill") {
        await this.store.skills.recordStats(item.itemId, {
          retrievedDelta: 1,
        });
      }
    }
  }
}

/** Owner feedback value that takes an episode out of memory without deleting it. */
export const RETIRED_EPISODE = "retired";

/** False for episodes the owner (or a cleanup) retired: their lessons may be stale. */
export function isLiveEpisode(ep: EpisodeRecord): boolean {
  return ep.ownerFeedback !== RETIRED_EPISODE;
}
