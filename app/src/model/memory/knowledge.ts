import type { KnowledgeProposer, Store } from "../store/Store";
import type { KnowledgeEntry, KnowledgeHistoryRecord } from "../types";
import type {
  CreateKnowledgeEntryInput,
  KnowledgeService,
  UpdateKnowledgeEntryPatch,
} from "./Memory";

const LEARNER_INITIAL_CONFIDENCE = 0.3;
const AUTHORITATIVE_INITIAL_CONFIDENCE = 1.0;
const MIN_FAILURES_FOR_LEARNER_REWORD = 2;
const MIN_HELPS_FOR_CONFIDENCE_RISE = 2;
const HELPED_CONFIDENCE_STEP = 0.2;
const FAILED_CONFIDENCE_STEP = 0.1;

export type KnowledgeTaskOutcome = "helped" | "failed" | "used";

/**
 * Manages typed knowledge entries (`rule`, `pitfall`, `site_fact`), enforcing
 * §8.5 confidence gating, learner rewording thresholds, and full history rollback.
 */
export class KnowledgeManager implements KnowledgeService {
  constructor(private readonly store: Store) {}

  async get(id: string): Promise<KnowledgeEntry | null> {
    return this.store.knowledge.get(id);
  }

  async listActive(): Promise<KnowledgeEntry[]> {
    return this.store.knowledge.listActive();
  }

  async createEntry(input: CreateKnowledgeEntryInput): Promise<KnowledgeEntry> {
    const text = input.text.trim();
    const reason = input.reason.trim();
    if (text.length === 0) {
      throw new Error("Knowledge entry text must not be empty");
    }
    if (reason.length === 0) {
      throw new Error("Knowledge entry creation requires a non-empty reason");
    }

    const confidence =
      input.proposedBy === "learner"
        ? LEARNER_INITIAL_CONFIDENCE
        : AUTHORITATIVE_INITIAL_CONFIDENCE;

    return this.store.knowledge.create({
      type: input.type,
      text,
      site: input.site ?? null,
      pageTypes: input.pageTypes,
      phases: input.phases,
      requiredTags: input.requiredTags,
      boostTags: input.boostTags,
      confidence,
      reason,
      proposedBy: input.proposedBy,
      taskId: input.taskId ?? null,
    });
  }

  async updateEntry(
    id: string,
    patch: UpdateKnowledgeEntryPatch,
    reason: string,
    proposedBy: KnowledgeProposer,
    taskId?: string | null,
  ): Promise<KnowledgeEntry | null> {
    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      throw new Error("Knowledge entry update requires a non-empty reason");
    }

    const existing = await this.store.knowledge.get(id);
    if (!existing) {
      return null;
    }

    const normalizedPatch: UpdateKnowledgeEntryPatch = { ...patch };
    if (patch.text !== undefined) {
      const nextText = patch.text.trim();
      if (nextText.length === 0) {
        throw new Error("Knowledge entry text must not be empty");
      }
      normalizedPatch.text = nextText;

      const isRewording = nextText !== existing.text;
      if (
        proposedBy === "learner" &&
        isRewording &&
        existing.timesFailed < MIN_FAILURES_FOR_LEARNER_REWORD
      ) {
        throw new Error(
          `Learner cannot reword knowledge entry until it has failed at least ${MIN_FAILURES_FOR_LEARNER_REWORD} times`,
        );
      }
    }

    return this.store.knowledge.update(
      id,
      normalizedPatch,
      trimmedReason,
      proposedBy,
      taskId ?? null,
    );
  }

  async recordTaskOutcome(
    entryId: string,
    outcome: KnowledgeTaskOutcome,
  ): Promise<KnowledgeEntry | null> {
    const existing = await this.store.knowledge.get(entryId);
    if (!existing) {
      return null;
    }

    let helpedDelta = 0;
    let failedDelta = 0;
    let confidenceDelta = 0;

    if (outcome === "helped") {
      helpedDelta = 1;
      const nextHelpedCount = existing.timesHelped + 1;
      if (nextHelpedCount >= MIN_HELPS_FOR_CONFIDENCE_RISE) {
        confidenceDelta = HELPED_CONFIDENCE_STEP;
      }
    } else if (outcome === "failed") {
      failedDelta = 1;
      confidenceDelta = -FAILED_CONFIDENCE_STEP;
    }

    return this.store.knowledge.recordStats(entryId, {
      usedDelta: 1,
      helpedDelta,
      failedDelta,
      confidenceDelta,
      lastUsedAt: new Date(),
    });
  }

  async getHistory(entryId: string): Promise<KnowledgeHistoryRecord[]> {
    return this.store.knowledge.getHistory(entryId);
  }

  async rollback(
    historyId: string,
    reason?: string,
  ): Promise<KnowledgeEntry | null> {
    return this.store.knowledge.rollback(historyId, reason);
  }
}
