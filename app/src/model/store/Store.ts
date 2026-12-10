import type {
  AppSettings,
  ApprovalLevel,
  ApprovalRecord,
  ApprovalStatus,
  AuthSecretRecord,
  CallRecord,
  CallUsage,
  Channel,
  Checkpoint,
  ConversationRecord,
  EpisodeKind,
  EpisodeRecord,
  HandoffRecord,
  HandoffStatus,
  KnowledgeEntry,
  KnowledgeHistoryRecord,
  KnowledgeType,
  LlmCallPurpose,
  LlmCallRecord,
  MessageRecord,
  MessageRole,
  OutboxRecord,
  PageSignature,
  PageType,
  PersonaFact,
  PersonaPreference,
  RetrievalCandidateScore,
  RetrievalLogRecord,
  RetrievalWeights,
  SignatureTag,
  SkillParameter,
  SkillRecord,
  SkillStepTemplate,
  Step,
  TaskMode,
  TaskPhase,
  TaskRecord,
  TaskScope,
  GateDecisionRecord,
  TaskStatus,
  TerminalTaskStatus,
  ToolCallRecord,
  ToolName,
} from "../types";
import type { MetricPoint, SpanKind, SpanPayload, SpanRecord, TraceSummary } from "../telemetry";
import type { AgentLimits, ProviderConfig, ProviderId, RoleAssignment } from "../providers";

/** A provider as stored: the key only encrypted (AUTH_ENCRYPTION_KEY), with its last characters. */
export interface StoredProvider extends ProviderConfig {
  apiKeyEnc: string | null;
  keyHint: string | null;
}

export type SaveProviderInput = Omit<StoredProvider, "createdAt" | "updatedAt">;

/** What the owner saved on the settings page. Nothing saved: no providers, no roles, null limits. */
export interface StoredModelSettings {
  providers: StoredProvider[];
  roles: RoleAssignment[];
  /** Null until the owner saves limits; may lack fields added later. */
  limits: Partial<AgentLimits> | null;
  /** The owner's IANA zone; null until saved (the environment's applies). */
  timeZone: string | null;
  /** The latest change to any of it. */
  updatedAt: string;
}

/** Input for idempotent message insertion. */
export interface InsertMessageInput {
  conversationId: string;
  taskId?: string | null;
  channel: Channel;
  externalId?: string | null;
  role: MessageRole;
  content: string;
  createdAt?: string | Date;
}

/** Input for creating a new task row. */
export interface CreateTaskInput {
  id?: string;
  conversationId: string;
  channel: Channel;
  mode: TaskMode;
  goal: string;
  status: TaskStatus;
  checkpoint: Checkpoint;
  skillId?: string | null;
  scope?: TaskScope;
}

/** Optional side-field updates when transitioning task status. */
export interface UpdateTaskStatusExtra {
  pendingQuestion?: string | null;
  summary?: string | null;
  startedAt?: string | Date | null;
  finishedAt?: string | Date | null;
}

/** Input for appending an LLM call row. */
export interface AppendLlmCallInput {
  id?: string;
  taskId: string;
  turn: number;
  purpose: LlmCallPurpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  durationMs: number;
  stopReason?: string | null;
  responseText?: string | null;
}

/** Input for appending a tool call row. */
export interface AppendToolCallInput {
  id?: string;
  taskId: string;
  llmCallId?: string | null;
  turn: number;
  toolName: ToolName | string;
  args: Record<string, unknown>;
  resultText: string;
  resultJson?: Record<string, unknown> | null;
  isError: boolean;
  screenshotPath?: string | null;
  durationMs: number;
  /** The run_script call this primitive ran inside. */
  parentToolCallId?: string | null;
}

/** Input for creating a pending approval request. */
export interface CreateApprovalInput {
  id?: string;
  taskId: string;
  toolCallId?: string | null;
  level: ApprovalLevel;
  step: Step;
  site: string;
  summary: string;
  tokenHash: string;
  expiresAt: string | Date;
  facts?: GateDecisionRecord | null;
}

/** Input for creating a pending handoff session. */
export interface CreateHandoffInput {
  id?: string;
  taskId: string;
  toolCallId?: string | null;
  reason: string;
  url: string;
  tokenHash: string;
  expiresAt: string | Date;
}

/** Input for inserting or updating a phone call record by Vapi call ID. */
export interface UpsertCallInput {
  vapiCallId: string;
  conversationId?: string | null;
  taskId?: string | null;
  direction: "inbound" | "outbound";
  controlUrl?: string | null;
  status: string;
  startedAt?: string | Date;
}

/** Input for enqueueing a transactional outbox message. */
export interface EnqueueOutboxInput {
  id?: string;
  taskId?: string | null;
  conversationId?: string | null;
  channel: Channel;
  kind: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  nextAttemptAt?: string | Date;
}

/** Input for creating a task or conversation episode. */
export interface CreateEpisodeInput {
  id?: string;
  kind: EpisodeKind;
  conversationId: string;
  taskId?: string | null;
  channel: Channel;
  goal?: string | null;
  sites?: string[];
  status?: string | null;
  turns?: number | null;
  durationMs?: number | null;
  whatWorked?: string[];
  whatFailed?: string[];
  summary: string;
  ownerFeedback?: string | null;
  linkedTaskEpisodeIds?: string[];
  messageIds?: string[];
}

/** Author source for knowledge entry mutations. */
export type KnowledgeProposer = "owner" | "learner" | "system";

/** Input for creating a new knowledge entry (and its initial history row). */
export interface CreateKnowledgeInput {
  type: KnowledgeType;
  text: string;
  site?: string | null;
  pageTypes?: PageType[];
  phases?: TaskPhase[];
  requiredTags?: SignatureTag[];
  boostTags?: SignatureTag[];
  confidence?: number;
  reason?: string;
  proposedBy?: KnowledgeProposer;
  taskId?: string | null;
}

/** Partial update applied to an existing knowledge entry. */
export interface UpdateKnowledgePatch {
  text?: string;
  site?: string | null;
  pageTypes?: PageType[];
  phases?: TaskPhase[];
  requiredTags?: SignatureTag[];
  boostTags?: SignatureTag[];
  confidence?: number;
  active?: boolean;
}

/** Incremental usage statistics recorded after retrieval/task completion. */
export interface KnowledgeStatsDelta {
  retrievedDelta?: number;
  usedDelta?: number;
  helpedDelta?: number;
  failedDelta?: number;
  confidenceDelta?: number;
  lastUsedAt?: string | Date;
}

/** Input for creating a new parameterized skill. */
export interface CreateSkillInput {
  name: string;
  goalPattern: string;
  site: string;
  parameters: SkillParameter[];
  steps: SkillStepTemplate[];
  confidence?: number;
  sourceTaskId?: string | null;
}

/** Incremental usage statistics for a skill. */
export interface SkillStatsDelta {
  retrievedDelta?: number;
  usedDelta?: number;
  helpedDelta?: number;
  confidenceDelta?: number;
  lastUsedAt?: string | Date;
}

/** Input for creating a learned persona preference. */
export interface CreatePersonaPreferenceInput {
  category: string;
  preference: string;
  site?: string | null;
  evidenceTaskIds?: string[];
  confidence?: number;
  observationCount?: number;
  lastSeenAt?: string | Date;
}

/** Partial update for a learned persona preference. */
export interface UpdatePersonaPreferencePatch {
  preference?: string;
  evidenceTaskIds?: string[];
  confidence?: number;
  observationCount?: number;
  lastSeenAt?: string | Date;
  active?: boolean;
}

/** Input for appending a retrieval audit log entry. */
export interface AppendRetrievalLogInput {
  taskId: string;
  turn: number;
  mode: "turn" | "recall";
  query?: string | null;
  signature: PageSignature;
  topCandidates: RetrievalCandidateScore[];
  packedItemIds: string[];
  totalTokens: number;
}

/** Partial update for application settings. */
export interface UpdateSettingsPatch {
  maxTurns?: number;
  maxConsecutiveFailedTurns?: number;
  fullTurnsKept?: number;
  contextTokenBudget?: number;
  retrievalTokenBudget?: number;
  conversationIdleHours?: number;
  phoneCallbackThresholdSeconds?: number;
  approvalTimeoutSeconds?: number;
  handoffTimeoutSeconds?: number;
  approvalMaxAttempts?: number;
  memoryEnabled?: boolean;
  retrievalWeights?: Partial<RetrievalWeights>;
}

/** One recorder flush: finished spans, their payloads (and shared prompt blobs), metric points. */
export interface WriteTelemetryInput {
  spans: SpanRecord[];
  /** `createdAt` (epoch ms, default now) starts the payload's retention clock. */
  payloads: Array<SpanPayload & { createdAt?: number }>;
  /** Added to the row of the same name and minute. */
  metrics: MetricPoint[];
}

/** Trace summaries started in [from, to), newest first, a page at a time. */
export interface SummaryQuery {
  from: number;
  to: number;
  status?: string;
  channel?: string;
  codeVersion?: string;
  settingsHash?: string;
  /** Words in the goal, any case. */
  q?: string;
  limit: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string | null;
}

/** Spans started in [from, to), oldest first, at most `limit`. */
export interface SpanQuery {
  from: number;
  to: number;
  kinds?: SpanKind[];
  limit: number;
}

/** Sizes and counts for the Store and System screens. */
export interface TelemetryStats {
  /** Every table of the app's schema, telemetry included. */
  tables: Array<{ table: string; rows: number; bytes: number }>;
  outboxPending: number;
  /** Memory look-ups in the range: tokens packed into the prompt and items packed. */
  retrievals: Array<{ totalTokens: number; packed: number }>;
  telemetry: { spans: number; payloads: number; bytes: number; oldestSpan: number | null };
}

/** Rows older than these times are deleted; summaries are kept. */
export interface TelemetryCutoffs {
  spans: Date;
  payloads: Date;
  metrics: Date;
}

/** Persistence boundary wrapping all 18 Postgres tables. */
export interface Store {
  /** Executes `fn` inside a single database transaction, rolling back on throw. */
  transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T>;

  /** Closes underlying database connections (optional for transaction-scoped views). */
  close?(): Promise<void>;

  conversations: {
    getOrCreateActive(
      channel: Channel,
      idleHours: number,
      now?: Date
    ): Promise<ConversationRecord>;
    close(id: string, endedAt?: Date): Promise<ConversationRecord | null>;
    get(id: string): Promise<ConversationRecord | null>;
    listClosedWithoutEpisode(): Promise<ConversationRecord[]>;
  };

  messages: {
    insertIdempotent(
      input: InsertMessageInput
    ): Promise<{ message: MessageRecord; inserted: boolean }>;
    listByConversation(conversationId: string): Promise<MessageRecord[]>;
    listByTask(taskId: string): Promise<MessageRecord[]>;
  };

  tasks: {
    create(input: CreateTaskInput): Promise<TaskRecord>;
    get(id: string): Promise<TaskRecord | null>;
    getActive(): Promise<TaskRecord | null>;
    getNextQueued(): Promise<TaskRecord | null>;
    listRecoverable(): Promise<TaskRecord[]>;
    listByConversation(conversationId: string): Promise<TaskRecord[]>;
    updateStatus(
      id: string,
      status: TaskStatus,
      extra?: UpdateTaskStatusExtra
    ): Promise<TaskRecord | null>;
    updateCheckpoint(
      id: string,
      checkpoint: Checkpoint
    ): Promise<TaskRecord | null>;
    updateScope(taskId: string, scope: TaskScope): Promise<TaskRecord | null>;
    setPendingQuestion(
      id: string,
      question: string | null
    ): Promise<TaskRecord | null>;
    incrementTurns(id: string, failedDelta: number): Promise<TaskRecord | null>;
    finish(
      id: string,
      status: TerminalTaskStatus,
      summary: string,
      finishedAt?: Date
    ): Promise<TaskRecord | null>;
  };

  llmCalls: {
    append(input: AppendLlmCallInput): Promise<LlmCallRecord>;
    listByTask(taskId: string): Promise<LlmCallRecord[]>;
  };

  toolCalls: {
    append(input: AppendToolCallInput): Promise<ToolCallRecord>;
    get(id: string): Promise<ToolCallRecord | null>;
    listByTask(taskId: string): Promise<ToolCallRecord[]>;
    listByTurn(taskId: string, turn: number): Promise<ToolCallRecord[]>;
  };

  approvals: {
    create(input: CreateApprovalInput): Promise<ApprovalRecord>;
    get(id: string): Promise<ApprovalRecord | null>;
    getByTokenHash(tokenHash: string): Promise<ApprovalRecord | null>;
    getPendingForTask(taskId: string): Promise<ApprovalRecord | null>;
    listPending(): Promise<ApprovalRecord[]>;
    incrementFailedAttempts(
      id: string,
      maxAttempts: number
    ): Promise<ApprovalRecord | null>;
    approve(id: string): Promise<ApprovalRecord | null>;
    deny(
      id: string,
      status?: Extract<ApprovalStatus, "denied" | "expired" | "locked">
    ): Promise<ApprovalRecord | null>;
    /** Atomically transitions status from 'approved' to 'used'; returns null if already used or not approved. */
    consumeApproved(id: string): Promise<ApprovalRecord | null>;
  };

  handoffs: {
    create(input: CreateHandoffInput): Promise<HandoffRecord>;
    get(id: string): Promise<HandoffRecord | null>;
    getByTokenHash(tokenHash: string): Promise<HandoffRecord | null>;
    getPendingForTask(taskId: string): Promise<HandoffRecord | null>;
    listPending(): Promise<HandoffRecord[]>;
    resolve(
      id: string,
      status: Exclude<HandoffStatus, "pending">
    ): Promise<HandoffRecord | null>;
  };

  calls: {
    upsertCall(input: UpsertCallInput): Promise<CallRecord>;
    getByVapiCallId(vapiCallId: string): Promise<CallRecord | null>;
    listByConversation(conversationId: string): Promise<CallRecord[]>;
    updateEndReport(
      vapiCallId: string,
      endedAt: string | Date,
      endedReason: string,
      transcript: string
    ): Promise<CallRecord | null>;
    /** Keeps a call's talking and standby seconds, and their cost, on its row. */
    recordUsage(vapiCallId: string, usage: CallUsage): Promise<CallRecord | null>;
  };

  outbox: {
    enqueue(input: EnqueueOutboxInput): Promise<OutboxRecord>;
    claimPending(limit: number, now?: Date): Promise<OutboxRecord[]>;
    markSent(id: string, sentAt?: Date): Promise<OutboxRecord | null>;
    markRetryOrFailed(
      id: string,
      nextAttemptAt: string | Date,
      lastError: string,
      failed?: boolean
    ): Promise<OutboxRecord | null>;
    listByTask(taskId: string): Promise<OutboxRecord[]>;
  };

  episodes: {
    create(input: CreateEpisodeInput): Promise<EpisodeRecord>;
    get(id: string): Promise<EpisodeRecord | null>;
    search(
      query: string,
      kind?: EpisodeKind,
      limit?: number
    ): Promise<EpisodeRecord[]>;
    listRecent(limit: number): Promise<EpisodeRecord[]>;
    setOwnerFeedback(
      id: string,
      feedback: string
    ): Promise<EpisodeRecord | null>;
  };

  knowledge: {
    create(input: CreateKnowledgeInput): Promise<KnowledgeEntry>;
    update(
      id: string,
      patch: UpdateKnowledgePatch,
      reason: string,
      proposedBy: KnowledgeProposer,
      taskId?: string | null
    ): Promise<KnowledgeEntry | null>;
    get(id: string): Promise<KnowledgeEntry | null>;
    listActive(): Promise<KnowledgeEntry[]>;
    recordStats(
      id: string,
      statsDelta: KnowledgeStatsDelta
    ): Promise<KnowledgeEntry | null>;
    getHistory(entryId: string): Promise<KnowledgeHistoryRecord[]>;
    rollback(
      historyId: string,
      reason?: string
    ): Promise<KnowledgeEntry | null>;
  };

  skills: {
    create(input: CreateSkillInput): Promise<SkillRecord>;
    get(id: string): Promise<SkillRecord | null>;
    listActive(): Promise<SkillRecord[]>;
    search(query: string, site?: string): Promise<SkillRecord[]>;
    recordStats(
      id: string,
      statsDelta: SkillStatsDelta
    ): Promise<SkillRecord | null>;
  };

  persona: {
    upsertFact(
      key: string,
      value: string,
      source: string
    ): Promise<PersonaFact>;
    listFacts(): Promise<PersonaFact[]>;
    deleteFact(key: string): Promise<boolean>;
    createPreference(
      input: CreatePersonaPreferenceInput
    ): Promise<PersonaPreference>;
    updatePreference(
      id: string,
      patch: UpdatePersonaPreferencePatch
    ): Promise<PersonaPreference | null>;
    listPreferences(): Promise<PersonaPreference[]>;
    deletePreference(id: string): Promise<boolean>;
  };

  retrievalLogs: {
    append(input: AppendRetrievalLogInput): Promise<RetrievalLogRecord>;
    listByTask(taskId: string): Promise<RetrievalLogRecord[]>;
  };

  authSecrets: {
    get(): Promise<AuthSecretRecord | null>;
    upsertPasscode(hash: string): Promise<AuthSecretRecord>;
    upsertTotp(encryptedSecret: string): Promise<AuthSecretRecord>;
    setFallbackCode(
      hash: string,
      expiresAt: string | Date
    ): Promise<AuthSecretRecord>;
    clearFallbackCode(): Promise<void>;
  };

  settings: {
    get(): Promise<AppSettings>;
    update(patch: UpdateSettingsPatch): Promise<AppSettings>;
  };

  /** CATScan telemetry (migration 006). Read by the monitor only; the runner never reads it. */
  telemetry: {
    /** Idempotent: a span or payload already stored is left as it is (a shared blob is touched). */
    write(input: WriteTelemetryInput): Promise<void>;
    listSpans(traceId: string): Promise<SpanRecord[]>;
    querySpans(query: SpanQuery): Promise<SpanRecord[]>;
    stats(range: { from: number; to: number }): Promise<TelemetryStats>;
    getSpan(spanId: string): Promise<SpanRecord | null>;
    /** A span's payload, or a shared blob by its "sha256:" id. */
    getPayload(id: string): Promise<SpanPayload | null>;
    upsertSummary(summary: TraceSummary): Promise<void>;
    getSummary(traceId: string): Promise<TraceSummary | null>;
    listSummaries(query: SummaryQuery): Promise<{ items: TraceSummary[]; nextCursor: string | null }>;
    /** Metric points with `from <= minute < to`, oldest first. */
    listMetrics(range: { from: number; to: number }): Promise<MetricPoint[]>;
    /** A task's approvals and hand-offs, for owner-wait time that survives a restart. */
    taskWaits(taskId: string): Promise<{ approvals: ApprovalRecord[]; handoffs: HandoffRecord[] }>;
    deleteBefore(cutoffs: TelemetryCutoffs): Promise<{ spans: number; payloads: number; metrics: number }>;
  };

  /** Providers, the model per role and limits from the settings page (§7.4). */
  modelSettings: {
    load(): Promise<StoredModelSettings>;
    /** Creates or replaces the provider with this id. */
    saveProvider(input: SaveProviderInput): Promise<StoredProvider>;
    deleteProvider(id: ProviderId): Promise<boolean>;
    /** Replaces the whole role list. */
    saveRoles(roles: RoleAssignment[]): Promise<void>;
    saveLimits(limits: AgentLimits): Promise<void>;
    saveTimeZone(timeZone: string): Promise<void>;
  };
}
