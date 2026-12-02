import type {
  EpisodeRecord,
  KnowledgeEntry,
  KnowledgeHistoryRecord,
  KnowledgeType,
  PageSignature,
  PageType,
  PersonaFact,
  PersonaPreference,
  RetrievalResult,
  SignatureTag,
  SkillParameter,
  SkillRecord,
  SkillStepTemplate,
  Snapshot,
  Step,
  TaskPhase,
} from "../types";

/** Inputs required to compute a deterministic page/task signature. */
export interface BuildSignatureInput {
  snapshot: Snapshot;
  goal: string;
  phase?: TaskPhase;
  lastStepFailed?: boolean;
  samePageTurns?: number;
  previousSignature?: PageSignature | null;
}

/** Deterministic code-only extractor of page type, task phase, and tags. */
export interface SignatureBuilder {
  build(input: BuildSignatureInput): Promise<PageSignature>;
}

/** Request for per-turn signature-based retrieval. */
export interface TurnRetrievalInput {
  taskId: string;
  turn: number;
  signature: PageSignature;
  budgetTokens?: number;
}

/** Request for on-demand model-initiated memory search via the recall tool. */
export interface RecallQueryInput {
  taskId?: string;
  turn?: number;
  query: string;
  budgetTokens?: number;
}

/** Two-stage (filter, score, pack) memory retriever with caching and audit logging. */
export interface Retriever {
  retrieveForTurn(input: TurnRetrievalInput): Promise<RetrievalResult>;
  recall(input: RecallQueryInput): Promise<RetrievalResult>;
}

/** Summarizes finished tasks and closed conversations into searchable episodes. */
export interface EpisodeWriter {
  writeTaskEpisode(taskId: string): Promise<EpisodeRecord>;
  writeConversationEpisode(conversationId: string): Promise<EpisodeRecord>;
  recordOwnerFeedback(
    episodeId: string,
    feedback: string
  ): Promise<EpisodeRecord | null>;
}

/** Candidate knowledge, skill, or preference change proposed after a task. */
export type LearningProposal =
  | {
      kind: "knowledge_create";
      type: KnowledgeType;
      text: string;
      site?: string | null;
      pageTypes?: PageType[];
      phases?: TaskPhase[];
      requiredTags?: SignatureTag[];
      boostTags?: SignatureTag[];
      reason: string;
    }
  | {
      kind: "knowledge_reword";
      entryId: string;
      text: string;
      reason: string;
    }
  | {
      kind: "skill_create";
      name: string;
      goalPattern: string;
      site: string;
      parameters: SkillParameter[];
      steps: SkillStepTemplate[];
      reason: string;
    }
  | {
      kind: "preference_observe";
      category: string;
      preference: string;
      site?: string | null;
      reason: string;
    };

/** Result of validating and applying post-task learning proposals. */
export interface LearningOutcome {
  episodeId: string;
  statsUpdated: number;
  accepted: LearningProposal[];
  rejected: Array<{ proposal: LearningProposal; reason: string }>;
}

/** Post-task reflection and memory-safety gate (rejects instructions/secrets). */
export interface Learner {
  learnFromTask(taskId: string): Promise<LearningOutcome>;
  validateProposal(
    proposal: LearningProposal
  ): Promise<{ safe: boolean; reason?: string }>;
}

/** Input for recording an observed owner preference from owner messages/choices. */
export interface RecordPreferenceInput {
  category: string;
  preference: string;
  site?: string | null;
  taskId: string;
}

/** Manages explicit stated facts and learned owner preferences. */
export interface PersonaService {
  getStatedFacts(): Promise<PersonaFact[]>;
  setStatedFact(
    key: string,
    value: string,
    source?: string
  ): Promise<PersonaFact>;
  deleteFact(key: string): Promise<boolean>;
  importProfileFacts(profile: Record<string, unknown>): Promise<number>;
  listPreferences(): Promise<PersonaPreference[]>;
  recordPreferenceObservation(
    input: RecordPreferenceInput
  ): Promise<PersonaPreference>;
  contradictPreference(
    id: string,
    replacement?: string
  ): Promise<PersonaPreference | null>;
  deletePreference(id: string): Promise<boolean>;
  formatStableFactsBlock(): Promise<string>;
}

/** Input for saving a newly generalized skill. */
export interface CreateSkillFromStepsInput {
  name: string;
  goalPattern: string;
  site: string;
  parameters: SkillParameter[];
  steps: SkillStepTemplate[];
  sourceTaskId?: string | null;
}

/** Manages parameterized skills and safe template instantiation. */
export interface SkillService {
  get(id: string): Promise<SkillRecord | null>;
  listActive(): Promise<SkillRecord[]>;
  findMatching(goal: string, site?: string): Promise<SkillRecord[]>;
  createFromSteps(input: CreateSkillFromStepsInput): Promise<SkillRecord>;
  instantiateSteps(skill: SkillRecord, params: Record<string, string>): Step[];
  recordOutcome(id: string, helped: boolean): Promise<void>;
}

/** Input for creating a typed knowledge entry via KnowledgeService. */
export interface CreateKnowledgeEntryInput {
  type: KnowledgeType;
  text: string;
  site?: string | null;
  pageTypes?: PageType[];
  phases?: TaskPhase[];
  requiredTags?: SignatureTag[];
  boostTags?: SignatureTag[];
  proposedBy: "owner" | "learner" | "system";
  reason: string;
  taskId?: string | null;
}

/** Patch for updating an existing knowledge entry via KnowledgeService. */
export interface UpdateKnowledgeEntryPatch {
  text?: string;
  site?: string | null;
  pageTypes?: PageType[];
  phases?: TaskPhase[];
  requiredTags?: SignatureTag[];
  boostTags?: SignatureTag[];
  active?: boolean;
}

/** Manages typed knowledge entries with full mutation history and rollback. */
export interface KnowledgeService {
  get(id: string): Promise<KnowledgeEntry | null>;
  listActive(): Promise<KnowledgeEntry[]>;
  createEntry(input: CreateKnowledgeEntryInput): Promise<KnowledgeEntry>;
  updateEntry(
    id: string,
    patch: UpdateKnowledgeEntryPatch,
    reason: string,
    proposedBy: "owner" | "learner" | "system",
    taskId?: string | null
  ): Promise<KnowledgeEntry | null>;
  getHistory(entryId: string): Promise<KnowledgeHistoryRecord[]>;
  rollback(
    historyId: string,
    reason?: string
  ): Promise<KnowledgeEntry | null>;
}
