import type { UserId } from "../../src/model/accounts";
import { randomUUID } from "node:crypto";
import type {
  AppendLlmCallInput,
  AppendRetrievalLogInput,
  AppendToolCallInput,
  CreateApprovalInput,
  CreateEpisodeInput,
  CreateHandoffInput,
  CreateKnowledgeInput,
  CreatePersonaPreferenceInput,
  CreateSkillInput,
  CreateTaskInput,
  EnqueueOutboxInput,
  InsertMessageInput,
  KnowledgeProposer,
  SaveProviderInput,
  StoredModelSettings,
  StoredProvider,
  KnowledgeStatsDelta,
  SkillStatsDelta,
  Store,
  UpdateKnowledgePatch,
  UpdatePersonaPreferencePatch,
  UpdateSettingsPatch,
  UpdateTaskStatusExtra,
  UpsertCallInput,
} from "../../src/model/store/Store";
import type {
  AppSettings,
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
  LlmCallRecord,
  MessageRecord,
  OutboxRecord,
  PersonaFact,
  PersonaPreference,
  RetrievalLogRecord,
  SkillRecord,
  TaskRecord,
  TaskScope,
  GateDecisionRecord,
  TaskStatus,
  TerminalTaskStatus,
  ToolCallRecord,
} from "../../src/model/types";
import type { MetricPoint, SpanPayload, SpanRecord, TraceSummary } from "../../src/model/telemetry";
import { decodeCursor, pageOf } from "../../src/model/store/pgTelemetry";
import type { AgentLimits, ProviderId, RoleAssignment } from "../../src/model/providers";

/** The four telemetry tables (migration 006). */
export interface FakeTelemetryState {
  spans: SpanRecord[];
  payloads: Array<SpanPayload & { createdAt: number }>;
  summaries: TraceSummary[];
  metrics: MetricPoint[];
}

/** Serializable snapshot of all 18 tables (and the telemetry tables) held by `FakeStore`. */
export interface FakeStoreState {
  telemetry: FakeTelemetryState;
  conversations: ConversationRecord[];
  messages: MessageRecord[];
  tasks: TaskRecord[];
  llmCalls: LlmCallRecord[];
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  handoffs: HandoffRecord[];
  calls: CallRecord[];
  outbox: OutboxRecord[];
  episodes: EpisodeRecord[];
  knowledge: KnowledgeEntry[];
  knowledgeHistory: KnowledgeHistoryRecord[];
  skills: SkillRecord[];
  personaFacts: PersonaFact[];
  personaPreferences: PersonaPreference[];
  retrievalLogs: RetrievalLogRecord[];
  authSecrets: AuthSecretRecord | null;
  settings: AppSettings;
  modelProviders: StoredProvider[];
  modelSettings: { roles: RoleAssignment[]; limits: Partial<AgentLimits> | null; timeZone: string | null; updatedAt: string };
}

const ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "waiting_approval",
  "waiting_handoff",
  "waiting_user",
]);

const RECOVERABLE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "waiting_approval",
  "waiting_handoff",
  "waiting_user",
  "queued",
]);

function toIso(value?: string | Date | null, fallback?: Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return (fallback ?? new Date()).toISOString();
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function countMatchedTokens(haystack: string, tokens: string[]): number {
  const lower = haystack.toLowerCase();
  let count = 0;
  for (const token of tokens) {
    if (lower.includes(token)) {
      count += 1;
    }
  }
  return count;
}

function createDefaultSettings(now = new Date().toISOString()): AppSettings {
  return {
    id: 1,
    maxTurns: 120,
    maxConsecutiveFailedTurns: 4,
    fullTurnsKept: 4,
    contextTokenBudget: 24000,
    retrievalTokenBudget: 800,
    conversationIdleHours: 6,
    phoneCallbackThresholdSeconds: 45,
    approvalTimeoutSeconds: 300,
    handoffTimeoutSeconds: 300,
    approvalMaxAttempts: 5,
    memoryEnabled: true,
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
    updatedAt: now,
  };
}

function createDefaultState(): FakeStoreState {
  return {
    telemetry: { spans: [], payloads: [], summaries: [], metrics: [] },
    conversations: [],
    messages: [],
    tasks: [],
    llmCalls: [],
    toolCalls: [],
    approvals: [],
    handoffs: [],
    calls: [],
    outbox: [],
    episodes: [],
    knowledge: [],
    knowledgeHistory: [],
    skills: [],
    personaFacts: [],
    personaPreferences: [],
    retrievalLogs: [],
    authSecrets: null,
    settings: createDefaultSettings(),
    modelProviders: [],
    modelSettings: { roles: [], limits: null, timeZone: null, updatedAt: new Date().toISOString() },
  };
}

function clampConfidence(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function applyKnowledgeSnapshot(
  entry: KnowledgeEntry,
  snapshot: Record<string, unknown>,
  now: string
): void {
  if (typeof snapshot.type === "string") {
    entry.type = snapshot.type as KnowledgeEntry["type"];
  }
  if (typeof snapshot.text === "string") {
    entry.text = snapshot.text;
  }
  if (snapshot.site === null || typeof snapshot.site === "string") {
    entry.site = snapshot.site;
  }
  if (Array.isArray(snapshot.pageTypes)) {
    entry.pageTypes = structuredClone(snapshot.pageTypes) as KnowledgeEntry["pageTypes"];
  }
  if (Array.isArray(snapshot.phases)) {
    entry.phases = structuredClone(snapshot.phases) as KnowledgeEntry["phases"];
  }
  if (Array.isArray(snapshot.requiredTags)) {
    entry.requiredTags = structuredClone(
      snapshot.requiredTags
    ) as KnowledgeEntry["requiredTags"];
  }
  if (Array.isArray(snapshot.boostTags)) {
    entry.boostTags = structuredClone(snapshot.boostTags) as KnowledgeEntry["boostTags"];
  }
  if (typeof snapshot.confidence === "number") {
    entry.confidence = snapshot.confidence;
  }
  if (typeof snapshot.active === "boolean") {
    entry.active = snapshot.active;
  }
  entry.updatedAt = now;
}

/** The one user whose harness a FakeStore holds. */
export const FAKE_USER_ID = "00000000-0000-4000-8000-000000000001" as UserId;

/**
 * In-memory `Store` implementation with transactional snapshot rollback,
 * idempotent message insertion, single-use approvals, and restart cloning.
 */
export class FakeStore implements Store {
  private state: FakeStoreState;

  constructor(initialState?: FakeStoreState) {
    this.state = initialState ? structuredClone(initialState) : createDefaultState();
  }

  /** Returns a deep-cloned snapshot of internal state for persistence/restart simulation. */
  snapshotState(): FakeStoreState {
    return structuredClone(this.state);
  }

  /** Replaces internal state with a deep clone of `snapshot`. */
  restoreState(snapshot: FakeStoreState): void {
    this.state = structuredClone(snapshot);
  }

  /** Creates a new `FakeStore` initialized from a deep clone of this store's state. */
  clone(): FakeStore {
    return new FakeStore(this.state);
  }

  async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    // Telemetry is written outside task transactions (as in Postgres): a rollback keeps it.
    const { telemetry: _telemetry, ...tables } = this.state;
    const snapshot = structuredClone(tables);
    try {
      return await fn(this);
    } catch (err) {
      this.state = { ...snapshot, telemetry: this.state.telemetry };
      throw err;
    }
  }

  async close(): Promise<void> {}

  conversations: Store["conversations"] = {
    getOrCreateActive: async (
      channel: Channel,
      idleHours: number,
      now?: Date
    ): Promise<ConversationRecord> => {
      const current = now ?? new Date();
      const currentIso = current.toISOString();
      const idleMs = idleHours * 3600 * 1000;

      const open = this.state.conversations
        .filter((c) => c.channel === channel && c.endedAt === null)
        .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))[0];

      if (open) {
        const elapsedMs = current.getTime() - Date.parse(open.lastMessageAt);
        if (elapsedMs < idleMs) {
          return structuredClone(open);
        }
        open.endedAt = currentIso;
      }

      const created: ConversationRecord = {
        id: randomUUID(),
        channel,
        startedAt: currentIso,
        lastMessageAt: currentIso,
        endedAt: null,
      };
      this.state.conversations.push(created);
      return structuredClone(created);
    },

    close: async (id: string, endedAt?: Date): Promise<ConversationRecord | null> => {
      const conv = this.state.conversations.find((c) => c.id === id);
      if (!conv) {
        return null;
      }
      conv.endedAt = toIso(endedAt);
      return structuredClone(conv);
    },

    get: async (id: string): Promise<ConversationRecord | null> => {
      const conv = this.state.conversations.find((c) => c.id === id);
      return conv ? structuredClone(conv) : null;
    },

    listClosedWithoutEpisode: async (): Promise<ConversationRecord[]> => {
      const coveredConversationIds = new Set(
        this.state.episodes
          .filter((ep) => ep.kind === "conversation")
          .map((ep) => ep.conversationId)
      );
      return this.state.conversations
        .filter((c) => c.endedAt !== null && !coveredConversationIds.has(c.id))
        .sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? ""))
        .map((c) => structuredClone(c));
    },
  };

  messages: Store["messages"] = {
    insertIdempotent: async (
      input: InsertMessageInput
    ): Promise<{ message: MessageRecord; inserted: boolean }> => {
      if (input.externalId !== undefined && input.externalId !== null) {
        const existing = this.state.messages.find(
          (m) => m.channel === input.channel && m.externalId === input.externalId
        );
        if (existing) {
          return { message: structuredClone(existing), inserted: false };
        }
      }

      const createdAt = toIso(input.createdAt);
      const message: MessageRecord = {
        id: randomUUID(),
        conversationId: input.conversationId,
        taskId: input.taskId ?? null,
        channel: input.channel,
        externalId: input.externalId ?? null,
        role: input.role,
        content: input.content,
        createdAt,
      };
      this.state.messages.push(message);

      const conv = this.state.conversations.find((c) => c.id === input.conversationId);
      if (conv && createdAt > conv.lastMessageAt) {
        conv.lastMessageAt = createdAt;
      }

      return { message: structuredClone(message), inserted: true };
    },

    listByConversation: async (conversationId: string): Promise<MessageRecord[]> => {
      return this.state.messages
        .filter((m) => m.conversationId === conversationId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((m) => structuredClone(m));
    },

    listByTask: async (taskId: string): Promise<MessageRecord[]> => {
      return this.state.messages
        .filter((m) => m.taskId === taskId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((m) => structuredClone(m));
    },
  };

  tasks: Store["tasks"] = {
    create: async (input: CreateTaskInput): Promise<TaskRecord> => {
      const now = new Date().toISOString();
      const task: TaskRecord = {
        id: input.id ?? randomUUID(),
        userId: FAKE_USER_ID,
        conversationId: input.conversationId,
        channel: input.channel,
        mode: input.mode,
        goal: input.goal,
        status: input.status,
        checkpoint: structuredClone(input.checkpoint),
        pendingQuestion: null,
        summary: null,
        turnCount: 0,
        consecutiveFailedTurns: 0,
        skillId: input.skillId ?? null,
        scope: input.scope ?? "action",
        createdAt: now,
        startedAt: input.status === "running" ? now : null,
        updatedAt: now,
        finishedAt: null,
      };
      this.state.tasks.push(task);
      return structuredClone(task);
    },

    get: async (id: string): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      return task ? structuredClone(task) : null;
    },

    getActive: async (): Promise<TaskRecord | null> => {
      const active = this.state.tasks
        .filter((t) => ACTIVE_TASK_STATUSES.has(t.status))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return active ? structuredClone(active) : null;
    },

    getNextQueued: async (): Promise<TaskRecord | null> => {
      const next = this.state.tasks
        .filter((t) => t.status === "queued")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      return next ? structuredClone(next) : null;
    },

    listRecoverable: async (): Promise<TaskRecord[]> => {
      return this.state.tasks
        .filter((t) => RECOVERABLE_TASK_STATUSES.has(t.status))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((t) => structuredClone(t));
    },

    listByConversation: async (conversationId: string): Promise<TaskRecord[]> => {
      return this.state.tasks
        .filter((t) => t.conversationId === conversationId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((t) => structuredClone(t));
    },

    updateStatus: async (
      id: string,
      status: TaskStatus,
      extra?: UpdateTaskStatusExtra
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      if (!task) {
        return null;
      }
      const now = new Date().toISOString();
      task.status = status;
      task.updatedAt = now;
      if (extra?.pendingQuestion !== undefined) {
        task.pendingQuestion = extra.pendingQuestion;
      }
      if (extra?.summary !== undefined) {
        task.summary = extra.summary;
      }
      if (extra?.startedAt !== undefined) {
        task.startedAt = extra.startedAt === null ? null : toIso(extra.startedAt);
      } else if (status === "running" && task.startedAt === null) {
        task.startedAt = now;
      }
      if (extra?.finishedAt !== undefined) {
        task.finishedAt = extra.finishedAt === null ? null : toIso(extra.finishedAt);
      }
      return structuredClone(task);
    },

    updateCheckpoint: async (
      id: string,
      checkpoint: Checkpoint
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      if (!task) {
        return null;
      }
      task.checkpoint = structuredClone(checkpoint);
      task.updatedAt = new Date().toISOString();
      return structuredClone(task);
    },

    updateScope: async (
      taskId: string,
      scope: TaskScope
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === taskId);
      if (!task) {
        return null;
      }
      task.scope = scope;
      task.updatedAt = new Date().toISOString();
      return structuredClone(task);
    },

    setPendingQuestion: async (
      id: string,
      question: string | null
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      if (!task) {
        return null;
      }
      task.pendingQuestion = question;
      task.updatedAt = new Date().toISOString();
      return structuredClone(task);
    },

    incrementTurns: async (
      id: string,
      failedDelta: number
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      if (!task) {
        return null;
      }
      task.turnCount += 1;
      task.consecutiveFailedTurns = Math.max(
        0,
        task.consecutiveFailedTurns + failedDelta
      );
      task.updatedAt = new Date().toISOString();
      return structuredClone(task);
    },

    finish: async (
      id: string,
      status: TerminalTaskStatus,
      summary: string,
      finishedAt?: Date
    ): Promise<TaskRecord | null> => {
      const task = this.state.tasks.find((t) => t.id === id);
      if (!task) {
        return null;
      }
      const ts = toIso(finishedAt);
      task.status = status;
      task.summary = summary;
      task.finishedAt = ts;
      task.updatedAt = ts;
      return structuredClone(task);
    },
  };

  llmCalls: Store["llmCalls"] = {
    append: async (input: AppendLlmCallInput): Promise<LlmCallRecord> => {
      const record: LlmCallRecord = {
        id: input.id ?? randomUUID(),
        taskId: input.taskId,
        turn: input.turn,
        purpose: input.purpose,
        model: input.model,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheReadTokens: input.cacheReadTokens,
        cacheWriteTokens: input.cacheWriteTokens,
        durationMs: input.durationMs,
        stopReason: input.stopReason ?? null,
        responseText: input.responseText ?? null,
        createdAt: new Date().toISOString(),
      };
      this.state.llmCalls.push(record);
      return structuredClone(record);
    },

    listByTask: async (taskId: string): Promise<LlmCallRecord[]> => {
      return this.state.llmCalls
        .filter((r) => r.taskId === taskId)
        .sort((a, b) => a.turn - b.turn || a.createdAt.localeCompare(b.createdAt))
        .map((r) => structuredClone(r));
    },
  };

  toolCalls: Store["toolCalls"] = {
    append: async (input: AppendToolCallInput): Promise<ToolCallRecord> => {
      const record: ToolCallRecord = {
        id: input.id ?? randomUUID(),
        taskId: input.taskId,
        llmCallId: input.llmCallId ?? null,
        turn: input.turn,
        toolName: input.toolName,
        args: structuredClone(input.args),
        resultText: input.resultText,
        resultJson: input.resultJson ? structuredClone(input.resultJson) : null,
        isError: input.isError,
        screenshotPath: input.screenshotPath ?? null,
        durationMs: input.durationMs,
        createdAt: new Date().toISOString(),
        ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
      };
      this.state.toolCalls.push(record);
      return structuredClone(record);
    },

    get: async (id: string): Promise<ToolCallRecord | null> => {
      const record = this.state.toolCalls.find((r) => r.id === id);
      return record ? structuredClone(record) : null;
    },

    listByTask: async (taskId: string): Promise<ToolCallRecord[]> => {
      return this.state.toolCalls
        .filter((r) => r.taskId === taskId)
        .sort((a, b) => a.turn - b.turn || a.createdAt.localeCompare(b.createdAt))
        .map((r) => structuredClone(r));
    },

    listByTurn: async (taskId: string, turn: number): Promise<ToolCallRecord[]> => {
      return this.state.toolCalls
        .filter((r) => r.taskId === taskId && r.turn === turn)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r) => structuredClone(r));
    },
  };

  approvals: Store["approvals"] = {
    create: async (input: CreateApprovalInput): Promise<ApprovalRecord> => {
      const record: ApprovalRecord = {
        id: input.id ?? randomUUID(),
        taskId: input.taskId,
        toolCallId: input.toolCallId ?? null,
        level: input.level,
        status: "pending",
        step: structuredClone(input.step),
        site: input.site,
        summary: input.summary,
        tokenHash: input.tokenHash,
        failedAttempts: 0,
        expiresAt: toIso(input.expiresAt),
        resolvedAt: null,
        usedAt: null,
        facts: input.facts ? structuredClone(input.facts) : null,
        createdAt: new Date().toISOString(),
      };
      this.state.approvals.push(record);
      return structuredClone(record);
    },

    get: async (id: string): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.id === id);
      return record ? structuredClone(record) : null;
    },

    getByTokenHash: async (tokenHash: string): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.tokenHash === tokenHash);
      return record ? structuredClone(record) : null;
    },

    getPendingForTask: async (taskId: string): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals
        .filter((a) => a.taskId === taskId && a.status === "pending")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return record ? structuredClone(record) : null;
    },

    listPending: async (): Promise<ApprovalRecord[]> => {
      return this.state.approvals
        .filter((a) => a.status === "pending")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((a) => structuredClone(a));
    },

    incrementFailedAttempts: async (
      id: string,
      maxAttempts: number
    ): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.id === id);
      if (!record) {
        return null;
      }
      record.failedAttempts += 1;
      if (record.failedAttempts >= maxAttempts && record.status === "pending") {
        record.status = "locked";
        record.resolvedAt = new Date().toISOString();
      }
      return structuredClone(record);
    },

    approve: async (id: string): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.id === id);
      if (!record || record.status !== "pending") {
        return null;
      }
      record.status = "approved";
      record.resolvedAt = new Date().toISOString();
      return structuredClone(record);
    },

    deny: async (
      id: string,
      status: Extract<ApprovalStatus, "denied" | "expired" | "locked"> = "denied"
    ): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.id === id);
      if (!record || record.status !== "pending") {
        return null;
      }
      record.status = status;
      record.resolvedAt = new Date().toISOString();
      return structuredClone(record);
    },

    consumeApproved: async (id: string): Promise<ApprovalRecord | null> => {
      const record = this.state.approvals.find((a) => a.id === id);
      if (!record || record.status !== "approved") {
        return null;
      }
      record.status = "used";
      record.usedAt = new Date().toISOString();
      return structuredClone(record);
    },
  };

  handoffs: Store["handoffs"] = {
    create: async (input: CreateHandoffInput): Promise<HandoffRecord> => {
      const record: HandoffRecord = {
        id: input.id ?? randomUUID(),
        taskId: input.taskId,
        toolCallId: input.toolCallId ?? null,
        status: "pending",
        reason: input.reason,
        url: input.url,
        tokenHash: input.tokenHash,
        expiresAt: toIso(input.expiresAt),
        resolvedAt: null,
        createdAt: new Date().toISOString(),
      };
      this.state.handoffs.push(record);
      return structuredClone(record);
    },

    get: async (id: string): Promise<HandoffRecord | null> => {
      const record = this.state.handoffs.find((h) => h.id === id);
      return record ? structuredClone(record) : null;
    },

    getByTokenHash: async (tokenHash: string): Promise<HandoffRecord | null> => {
      const record = this.state.handoffs.find((h) => h.tokenHash === tokenHash);
      return record ? structuredClone(record) : null;
    },

    getPendingForTask: async (taskId: string): Promise<HandoffRecord | null> => {
      const record = this.state.handoffs
        .filter((h) => h.taskId === taskId && h.status === "pending")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return record ? structuredClone(record) : null;
    },

    listPending: async (): Promise<HandoffRecord[]> => {
      return this.state.handoffs
        .filter((h) => h.status === "pending")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((h) => structuredClone(h));
    },

    resolve: async (
      id: string,
      status: Exclude<HandoffStatus, "pending">
    ): Promise<HandoffRecord | null> => {
      const record = this.state.handoffs.find((h) => h.id === id);
      if (!record || record.status !== "pending") {
        return null;
      }
      record.status = status;
      record.resolvedAt = new Date().toISOString();
      return structuredClone(record);
    },
  };

  calls: Store["calls"] = {
    upsertCall: async (input: UpsertCallInput): Promise<CallRecord> => {
      const now = new Date().toISOString();
      const existing = this.state.calls.find(
        (c) => c.vapiCallId === input.vapiCallId
      );
      if (existing) {
        if (input.conversationId !== undefined) {
          existing.conversationId = input.conversationId;
        }
        if (input.taskId !== undefined) {
          existing.taskId = input.taskId;
        }
        existing.direction = input.direction;
        if (input.controlUrl !== undefined) {
          existing.controlUrl = input.controlUrl;
        }
        existing.status = input.status;
        existing.updatedAt = now;
        return structuredClone(existing);
      }

      const created: CallRecord = {
        id: randomUUID(),
        vapiCallId: input.vapiCallId,
        conversationId: input.conversationId ?? null,
        taskId: input.taskId ?? null,
        direction: input.direction,
        controlUrl: input.controlUrl ?? null,
        status: input.status,
        startedAt: toIso(input.startedAt),
        endedAt: null,
        endedReason: null,
        transcript: null,
        voiceProvider: null,
        activeSeconds: null,
        standbySeconds: null,
        costUsd: null,
        createdAt: now,
        updatedAt: now,
      };
      this.state.calls.push(created);
      return structuredClone(created);
    },

    getByVapiCallId: async (vapiCallId: string): Promise<CallRecord | null> => {
      const record = this.state.calls.find((c) => c.vapiCallId === vapiCallId);
      return record ? structuredClone(record) : null;
    },

    listByConversation: async (conversationId: string): Promise<CallRecord[]> => {
      return this.state.calls
        .filter((c) => c.conversationId === conversationId)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
        .map((c) => structuredClone(c));
    },

    updateEndReport: async (
      vapiCallId: string,
      endedAt: string | Date,
      endedReason: string,
      transcript: string
    ): Promise<CallRecord | null> => {
      const record = this.state.calls.find((c) => c.vapiCallId === vapiCallId);
      if (!record) {
        return null;
      }
      record.endedAt = toIso(endedAt);
      record.endedReason = endedReason;
      record.transcript = transcript;
      record.status = "ended";
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },

    recordUsage: async (vapiCallId: string, usage: CallUsage): Promise<CallRecord | null> => {
      const record = this.state.calls.find((c) => c.vapiCallId === vapiCallId);
      if (!record) return null;
      record.voiceProvider = usage.provider;
      record.activeSeconds = usage.activeSeconds;
      record.standbySeconds = usage.standbySeconds;
      record.costUsd = usage.costUsd;
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },
  };

  outbox: Store["outbox"] = {
    enqueue: async (input: EnqueueOutboxInput): Promise<OutboxRecord> => {
      const now = new Date().toISOString();
      const record: OutboxRecord = {
        id: input.id ?? randomUUID(),
        userId: FAKE_USER_ID,
        taskId: input.taskId ?? null,
        conversationId: input.conversationId ?? null,
        channel: input.channel,
        kind: input.kind,
        payload: structuredClone(input.payload),
        status: "pending",
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        nextAttemptAt: toIso(input.nextAttemptAt),
        lastError: null,
        sentAt: null,
        createdAt: now,
      };
      this.state.outbox.push(record);
      return structuredClone(record);
    },

    claimPending: async (limit: number, now?: Date): Promise<OutboxRecord[]> => {
      const cutoff = (now ?? new Date()).getTime();
      return this.state.outbox
        .filter(
          (row) =>
            row.status === "pending" && Date.parse(row.nextAttemptAt) <= cutoff
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit)
        .map((row) => structuredClone(row));
    },

    markSent: async (id: string, sentAt?: Date): Promise<OutboxRecord | null> => {
      const row = this.state.outbox.find((r) => r.id === id);
      if (!row) {
        return null;
      }
      row.status = "sent";
      row.sentAt = toIso(sentAt);
      return structuredClone(row);
    },

    markRetryOrFailed: async (
      id: string,
      nextAttemptAt: string | Date,
      lastError: string,
      failed?: boolean
    ): Promise<OutboxRecord | null> => {
      const row = this.state.outbox.find((r) => r.id === id);
      if (!row) {
        return null;
      }
      row.attempts += 1;
      row.nextAttemptAt = toIso(nextAttemptAt);
      row.lastError = lastError;
      if (failed || row.attempts >= row.maxAttempts) {
        row.status = "failed";
      }
      return structuredClone(row);
    },

    listByTask: async (taskId: string): Promise<OutboxRecord[]> => {
      return this.state.outbox
        .filter((r) => r.taskId === taskId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r) => structuredClone(r));
    },
  };

  episodes: Store["episodes"] = {
    create: async (input: CreateEpisodeInput): Promise<EpisodeRecord> => {
      const record: EpisodeRecord = {
        id: input.id ?? randomUUID(),
        kind: input.kind,
        conversationId: input.conversationId,
        taskId: input.taskId ?? null,
        channel: input.channel,
        goal: input.goal ?? null,
        sites: [...(input.sites ?? [])],
        status: input.status ?? null,
        turns: input.turns ?? null,
        durationMs: input.durationMs ?? null,
        whatWorked: [...(input.whatWorked ?? [])],
        whatFailed: [...(input.whatFailed ?? [])],
        summary: input.summary,
        ownerFeedback: input.ownerFeedback ?? null,
        linkedTaskEpisodeIds: [...(input.linkedTaskEpisodeIds ?? [])],
        messageIds: [...(input.messageIds ?? [])],
        createdAt: new Date().toISOString(),
      };
      this.state.episodes.push(record);
      return structuredClone(record);
    },

    get: async (id: string): Promise<EpisodeRecord | null> => {
      const record = this.state.episodes.find((e) => e.id === id);
      return record ? structuredClone(record) : null;
    },

    search: async (
      query: string,
      kind?: EpisodeKind,
      limit = 10
    ): Promise<EpisodeRecord[]> => {
      const tokens = tokenizeQuery(query);
      const filtered = this.state.episodes.filter(
        (ep) => kind === undefined || ep.kind === kind
      );

      if (tokens.length === 0) {
        return filtered
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, limit)
          .map((ep) => structuredClone(ep));
      }

      return filtered
        .map((ep) => {
          const text = [
            ep.goal ?? "",
            ep.summary,
            ...ep.sites,
            ...ep.whatWorked,
            ...ep.whatFailed,
          ].join(" ");
          return { ep, score: countMatchedTokens(text, tokens) };
        })
        .filter((item) => item.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score || b.ep.createdAt.localeCompare(a.ep.createdAt)
        )
        .slice(0, limit)
        .map((item) => structuredClone(item.ep));
    },

    listRecent: async (limit: number): Promise<EpisodeRecord[]> => {
      return [...this.state.episodes]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map((ep) => structuredClone(ep));
    },

    setOwnerFeedback: async (
      id: string,
      feedback: string
    ): Promise<EpisodeRecord | null> => {
      const ep = this.state.episodes.find((e) => e.id === id);
      if (!ep) {
        return null;
      }
      ep.ownerFeedback = feedback;
      return structuredClone(ep);
    },
  };

  knowledge: Store["knowledge"] = {
    create: async (input: CreateKnowledgeInput): Promise<KnowledgeEntry> => {
      const now = new Date().toISOString();
      const entry: KnowledgeEntry = {
        id: randomUUID(),
        type: input.type,
        text: input.text,
        site: input.site ?? null,
        pageTypes: [...(input.pageTypes ?? [])],
        phases: [...(input.phases ?? [])],
        requiredTags: [...(input.requiredTags ?? [])],
        boostTags: [...(input.boostTags ?? [])],
        timesRetrieved: 0,
        timesUsed: 0,
        timesHelped: 0,
        timesFailed: 0,
        confidence: input.confidence ?? 0.3,
        lastUsedAt: null,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      this.state.knowledge.push(entry);

      this.state.knowledgeHistory.push({
        id: randomUUID(),
        entryId: entry.id,
        action: "create",
        previousSnapshot: null,
        newSnapshot: structuredClone(entry) as unknown as Record<string, unknown>,
        reason: input.reason ?? "created",
        proposedBy: input.proposedBy ?? "system",
        taskId: input.taskId ?? null,
        createdAt: now,
      });

      return structuredClone(entry);
    },

    update: async (
      id: string,
      patch: UpdateKnowledgePatch,
      reason: string,
      proposedBy: KnowledgeProposer,
      taskId?: string | null
    ): Promise<KnowledgeEntry | null> => {
      const entry = this.state.knowledge.find((k) => k.id === id);
      if (!entry) {
        return null;
      }
      const now = new Date().toISOString();
      const previousSnapshot = structuredClone(entry) as unknown as Record<
        string,
        unknown
      >;
      const wasActive = entry.active;

      if (patch.text !== undefined) {
        entry.text = patch.text;
      }
      if (patch.site !== undefined) {
        entry.site = patch.site;
      }
      if (patch.pageTypes !== undefined) {
        entry.pageTypes = [...patch.pageTypes];
      }
      if (patch.phases !== undefined) {
        entry.phases = [...patch.phases];
      }
      if (patch.requiredTags !== undefined) {
        entry.requiredTags = [...patch.requiredTags];
      }
      if (patch.boostTags !== undefined) {
        entry.boostTags = [...patch.boostTags];
      }
      if (patch.confidence !== undefined) {
        entry.confidence = patch.confidence;
      }
      if (patch.active !== undefined) {
        entry.active = patch.active;
      }
      entry.updatedAt = now;

      const action =
        patch.active === false && wasActive ? "deactivate" : "update";

      this.state.knowledgeHistory.push({
        id: randomUUID(),
        entryId: entry.id,
        action,
        previousSnapshot,
        newSnapshot: structuredClone(entry) as unknown as Record<string, unknown>,
        reason,
        proposedBy,
        taskId: taskId ?? null,
        createdAt: now,
      });

      return structuredClone(entry);
    },

    get: async (id: string): Promise<KnowledgeEntry | null> => {
      const entry = this.state.knowledge.find((k) => k.id === id);
      return entry ? structuredClone(entry) : null;
    },

    listActive: async (): Promise<KnowledgeEntry[]> => {
      return this.state.knowledge
        .filter((k) => k.active)
        .map((k) => structuredClone(k));
    },

    recordStats: async (
      id: string,
      statsDelta: KnowledgeStatsDelta
    ): Promise<KnowledgeEntry | null> => {
      const entry = this.state.knowledge.find((k) => k.id === id);
      if (!entry) {
        return null;
      }
      entry.timesRetrieved += statsDelta.retrievedDelta ?? 0;
      entry.timesUsed += statsDelta.usedDelta ?? 0;
      entry.timesHelped += statsDelta.helpedDelta ?? 0;
      entry.timesFailed += statsDelta.failedDelta ?? 0;
      if (statsDelta.confidenceDelta !== undefined) {
        entry.confidence = clampConfidence(
          entry.confidence + statsDelta.confidenceDelta
        );
      }
      if (statsDelta.lastUsedAt !== undefined) {
        entry.lastUsedAt = toIso(statsDelta.lastUsedAt);
      }
      entry.updatedAt = new Date().toISOString();
      return structuredClone(entry);
    },

    getHistory: async (entryId: string): Promise<KnowledgeHistoryRecord[]> => {
      return this.state.knowledgeHistory
        .filter((h) => h.entryId === entryId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((h) => structuredClone(h));
    },

    rollback: async (
      historyId: string,
      reason?: string
    ): Promise<KnowledgeEntry | null> => {
      const history = this.state.knowledgeHistory.find(
        (h) => h.id === historyId
      );
      if (!history) {
        return null;
      }
      const entry = this.state.knowledge.find((k) => k.id === history.entryId);
      if (!entry) {
        return null;
      }

      const now = new Date().toISOString();
      const previousSnapshot = structuredClone(entry) as unknown as Record<
        string,
        unknown
      >;

      if (history.previousSnapshot !== null) {
        applyKnowledgeSnapshot(entry, history.previousSnapshot, now);
      } else {
        entry.active = false;
        entry.updatedAt = now;
      }

      this.state.knowledgeHistory.push({
        id: randomUUID(),
        entryId: entry.id,
        action: "rollback",
        previousSnapshot,
        newSnapshot: structuredClone(entry) as unknown as Record<string, unknown>,
        reason: reason ?? `rollback ${historyId}`,
        proposedBy: "system",
        taskId: history.taskId,
        createdAt: now,
      });

      return structuredClone(entry);
    },
  };

  skills: Store["skills"] = {
    create: async (input: CreateSkillInput): Promise<SkillRecord> => {
      const now = new Date().toISOString();
      const skill: SkillRecord = {
        id: randomUUID(),
        name: input.name,
        goalPattern: input.goalPattern,
        site: input.site,
        parameters: structuredClone(input.parameters),
        steps: structuredClone(input.steps),
        timesRetrieved: 0,
        timesUsed: 0,
        timesHelped: 0,
        confidence: input.confidence ?? 0.5,
        lastUsedAt: null,
        sourceTaskId: input.sourceTaskId ?? null,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      this.state.skills.push(skill);
      return structuredClone(skill);
    },

    get: async (id: string): Promise<SkillRecord | null> => {
      const skill = this.state.skills.find((s) => s.id === id);
      return skill ? structuredClone(skill) : null;
    },

    listActive: async (): Promise<SkillRecord[]> => {
      return this.state.skills
        .filter((s) => s.active)
        .map((s) => structuredClone(s));
    },

    search: async (query: string, site?: string): Promise<SkillRecord[]> => {
      const tokens = tokenizeQuery(query);
      const siteLower = site?.toLowerCase();
      const candidates = this.state.skills.filter(
        (s) =>
          s.active &&
          (siteLower === undefined || s.site.toLowerCase() === siteLower)
      );

      if (tokens.length === 0) {
        return candidates
          .sort((a, b) => b.confidence - a.confidence)
          .map((s) => structuredClone(s));
      }

      return candidates
        .map((s) => {
          const text = [
            s.name,
            s.goalPattern,
            s.site,
            ...s.parameters.map((p) => `${p.name} ${p.description}`),
          ].join(" ");
          return { skill: s, score: countMatchedTokens(text, tokens) };
        })
        .filter((item) => item.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.skill.confidence - a.skill.confidence ||
            b.skill.updatedAt.localeCompare(a.skill.updatedAt)
        )
        .map((item) => structuredClone(item.skill));
    },

    recordStats: async (
      id: string,
      statsDelta: SkillStatsDelta
    ): Promise<SkillRecord | null> => {
      const skill = this.state.skills.find((s) => s.id === id);
      if (!skill) {
        return null;
      }
      skill.timesRetrieved += statsDelta.retrievedDelta ?? 0;
      skill.timesUsed += statsDelta.usedDelta ?? 0;
      skill.timesHelped += statsDelta.helpedDelta ?? 0;
      if (statsDelta.confidenceDelta !== undefined) {
        skill.confidence = clampConfidence(
          skill.confidence + statsDelta.confidenceDelta
        );
      }
      if (statsDelta.lastUsedAt !== undefined) {
        skill.lastUsedAt = toIso(statsDelta.lastUsedAt);
      }
      skill.updatedAt = new Date().toISOString();
      return structuredClone(skill);
    },
  };

  persona: Store["persona"] = {
    upsertFact: async (
      key: string,
      value: string,
      source: string
    ): Promise<PersonaFact> => {
      const now = new Date().toISOString();
      const existing = this.state.personaFacts.find((f) => f.key === key);
      if (existing) {
        existing.value = value;
        existing.source = source;
        existing.updatedAt = now;
        return structuredClone(existing);
      }
      const created: PersonaFact = {
        key,
        value,
        source,
        createdAt: now,
        updatedAt: now,
      };
      this.state.personaFacts.push(created);
      return structuredClone(created);
    },

    listFacts: async (): Promise<PersonaFact[]> => {
      return [...this.state.personaFacts]
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((f) => structuredClone(f));
    },

    deleteFact: async (key: string): Promise<boolean> => {
      const idx = this.state.personaFacts.findIndex((f) => f.key === key);
      if (idx === -1) {
        return false;
      }
      this.state.personaFacts.splice(idx, 1);
      return true;
    },

    createPreference: async (
      input: CreatePersonaPreferenceInput
    ): Promise<PersonaPreference> => {
      const now = new Date().toISOString();
      const pref: PersonaPreference = {
        id: randomUUID(),
        category: input.category,
        preference: input.preference,
        site: input.site ?? null,
        evidenceTaskIds: [...(input.evidenceTaskIds ?? [])],
        confidence: input.confidence ?? 0.3,
        observationCount: input.observationCount ?? 1,
        lastSeenAt: toIso(input.lastSeenAt),
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      this.state.personaPreferences.push(pref);
      return structuredClone(pref);
    },

    updatePreference: async (
      id: string,
      patch: UpdatePersonaPreferencePatch
    ): Promise<PersonaPreference | null> => {
      const pref = this.state.personaPreferences.find((p) => p.id === id);
      if (!pref) {
        return null;
      }
      if (patch.preference !== undefined) {
        pref.preference = patch.preference;
      }
      if (patch.evidenceTaskIds !== undefined) {
        pref.evidenceTaskIds = [...patch.evidenceTaskIds];
      }
      if (patch.confidence !== undefined) {
        pref.confidence = patch.confidence;
      }
      if (patch.observationCount !== undefined) {
        pref.observationCount = patch.observationCount;
      }
      if (patch.lastSeenAt !== undefined) {
        pref.lastSeenAt = toIso(patch.lastSeenAt);
      }
      if (patch.active !== undefined) {
        pref.active = patch.active;
      }
      pref.updatedAt = new Date().toISOString();
      return structuredClone(pref);
    },

    listPreferences: async (): Promise<PersonaPreference[]> => {
      return [...this.state.personaPreferences]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((p) => structuredClone(p));
    },

    deletePreference: async (id: string): Promise<boolean> => {
      const idx = this.state.personaPreferences.findIndex((p) => p.id === id);
      if (idx === -1) {
        return false;
      }
      this.state.personaPreferences.splice(idx, 1);
      return true;
    },
  };

  retrievalLogs: Store["retrievalLogs"] = {
    append: async (input: AppendRetrievalLogInput): Promise<RetrievalLogRecord> => {
      const record: RetrievalLogRecord = {
        id: randomUUID(),
        taskId: input.taskId,
        turn: input.turn,
        mode: input.mode,
        query: input.query ?? null,
        signature: structuredClone(input.signature),
        topCandidates: structuredClone(input.topCandidates),
        packedItemIds: [...input.packedItemIds],
        totalTokens: input.totalTokens,
        createdAt: new Date().toISOString(),
      };
      this.state.retrievalLogs.push(record);
      return structuredClone(record);
    },

    listByTask: async (taskId: string): Promise<RetrievalLogRecord[]> => {
      return this.state.retrievalLogs
        .filter((r) => r.taskId === taskId)
        .sort((a, b) => a.turn - b.turn || a.createdAt.localeCompare(b.createdAt))
        .map((r) => structuredClone(r));
    },
  };

  authSecrets: Store["authSecrets"] = {
    get: async (): Promise<AuthSecretRecord | null> => {
      return this.state.authSecrets
        ? structuredClone(this.state.authSecrets)
        : null;
    },

    upsertPasscode: async (hash: string): Promise<AuthSecretRecord> => {
      const record = this.ensureAuthSecrets();
      record.passcodeHash = hash;
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },

    upsertTotp: async (encryptedSecret: string): Promise<AuthSecretRecord> => {
      const record = this.ensureAuthSecrets();
      record.totpEncryptedSecret = encryptedSecret;
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },

    setFallbackCode: async (
      hash: string,
      expiresAt: string | Date
    ): Promise<AuthSecretRecord> => {
      const record = this.ensureAuthSecrets();
      record.fallbackCodeHash = hash;
      record.fallbackCodeExpiresAt = toIso(expiresAt);
      record.updatedAt = new Date().toISOString();
      return structuredClone(record);
    },

    clearFallbackCode: async (): Promise<void> => {
      if (!this.state.authSecrets) {
        return;
      }
      this.state.authSecrets.fallbackCodeHash = null;
      this.state.authSecrets.fallbackCodeExpiresAt = null;
      this.state.authSecrets.updatedAt = new Date().toISOString();
    },
  };

  telemetry: Store["telemetry"] = {
    write: async (input) => {
      const t = this.state.telemetry;
      for (const span of input.spans) {
        if (!t.spans.some((s) => s.spanId === span.spanId)) t.spans.push(structuredClone(span));
      }
      for (const p of input.payloads) {
        const createdAt = p.createdAt ?? Date.now();
        const existing = t.payloads.find((x) => x.spanId === p.spanId);
        if (existing) existing.createdAt = Math.max(existing.createdAt, createdAt);
        else t.payloads.push({ ...structuredClone(p), createdAt });
      }
      for (const m of input.metrics) {
        const existing = t.metrics.find((x) => x.name === m.name && x.minute === m.minute);
        if (existing) {
          existing.value += m.value;
          existing.count += m.count;
        } else {
          t.metrics.push({ ...m });
        }
      }
    },
    listSpans: async (traceId) =>
      this.state.telemetry.spans
        .filter((s) => s.traceId === traceId)
        .sort((a, b) => a.startedAt - b.startedAt || a.spanId.localeCompare(b.spanId))
        .map((s) => structuredClone(s)),
    querySpans: async (q) =>
      this.state.telemetry.spans
        .filter((s) => s.startedAt >= q.from && s.startedAt < q.to)
        .filter((s) => !q.kinds || q.kinds.length === 0 || q.kinds.includes(s.kind))
        .sort((a, b) => a.startedAt - b.startedAt || a.spanId.localeCompare(b.spanId))
        .slice(0, q.limit)
        .map((s) => structuredClone(s)),
    stats: async ({ from, to }) => {
      const s = this.state;
      const sized = (table: string, rows: unknown[]) => ({ table, rows: rows.length, bytes: JSON.stringify(rows).length });
      const tables = [
        sized("approvals", s.approvals),
        sized("auth_secrets", s.authSecrets ? [s.authSecrets] : []),
        sized("calls", s.calls),
        sized("conversations", s.conversations),
        sized("episodes", s.episodes),
        sized("handoffs", s.handoffs),
        sized("knowledge_entries", s.knowledge),
        sized("knowledge_history", s.knowledgeHistory),
        sized("llm_calls", s.llmCalls),
        sized("messages", s.messages),
        sized("monitor_metrics", s.telemetry.metrics),
        sized("outbox", s.outbox),
        sized("persona_facts", s.personaFacts),
        sized("persona_preferences", s.personaPreferences),
        sized("retrieval_logs", s.retrievalLogs),
        sized("settings", [s.settings]),
        sized("skills", s.skills),
        sized("tasks", s.tasks),
        sized("tool_calls", s.toolCalls),
        sized("trace_payloads", s.telemetry.payloads),
        sized("trace_spans", s.telemetry.spans),
        sized("trace_summaries", s.telemetry.summaries),
      ];
      const telemetryBytes = tables.filter((t) => t.table.startsWith("trace_") || t.table === "monitor_metrics").reduce((n, t) => n + t.bytes, 0);
      return {
        tables,
        outboxPending: s.outbox.filter((o) => o.status === "pending").length,
        retrievals: s.retrievalLogs
          .filter((r) => Date.parse(r.createdAt) >= from && Date.parse(r.createdAt) < to)
          .map((r) => ({ totalTokens: r.totalTokens, packed: r.packedItemIds.length })),
        telemetry: {
          spans: s.telemetry.spans.length,
          payloads: s.telemetry.payloads.length,
          bytes: telemetryBytes,
          oldestSpan: s.telemetry.spans.length ? Math.min(...s.telemetry.spans.map((x) => x.startedAt)) : null,
        },
      };
    },
    getSpan: async (spanId) => {
      const span = this.state.telemetry.spans.find((s) => s.spanId === spanId);
      return span ? structuredClone(span) : null;
    },
    getPayload: async (id) => {
      const p = this.state.telemetry.payloads.find((x) => x.spanId === id);
      if (!p) return null;
      const { createdAt: _createdAt, ...payload } = structuredClone(p);
      return payload;
    },
    upsertSummary: async (summary) => {
      const t = this.state.telemetry;
      t.summaries = [...t.summaries.filter((s) => s.traceId !== summary.traceId), structuredClone(summary)];
    },
    getSummary: async (traceId) => {
      const s = this.state.telemetry.summaries.find((x) => x.traceId === traceId);
      return s ? structuredClone(s) : null;
    },
    listSummaries: async (q) => {
      const cursor = decodeCursor(q.cursor);
      const words = q.q?.toLowerCase();
      const rows = this.state.telemetry.summaries
        .filter((s) => s.startedAt >= q.from && s.startedAt < q.to)
        .filter((s) => !q.status || s.status === q.status)
        .filter((s) => !q.channel || s.channel === q.channel)
        .filter((s) => !q.codeVersion || s.codeVersion === q.codeVersion)
        .filter((s) => !q.settingsHash || s.settingsHash === q.settingsHash)
        .filter((s) => !words || s.goal.toLowerCase().includes(words))
        .sort((a, b) => b.startedAt - a.startedAt || (b.traceId < a.traceId ? -1 : b.traceId > a.traceId ? 1 : 0))
        .filter((s) => !cursor || s.startedAt < cursor.startedAt || (s.startedAt === cursor.startedAt && s.traceId < cursor.traceId))
        .slice(0, q.limit + 1)
        .map((s) => structuredClone(s));
      return pageOf(rows, q.limit);
    },
    listMetrics: async ({ from, to }) =>
      this.state.telemetry.metrics
        .filter((m) => m.minute >= from && m.minute < to)
        .sort((a, b) => a.minute - b.minute || a.name.localeCompare(b.name))
        .map((m) => ({ ...m })),
    taskWaits: async (taskId) => ({
      approvals: this.state.approvals.filter((a) => a.taskId === taskId).map((a) => structuredClone(a)),
      handoffs: this.state.handoffs.filter((h) => h.taskId === taskId).map((h) => structuredClone(h)),
    }),
    deleteBefore: async (cut) => {
      const t = this.state.telemetry;
      const before = { spans: t.spans.length, payloads: t.payloads.length, metrics: t.metrics.length };
      t.spans = t.spans.filter((s) => s.startedAt >= cut.spans.getTime());
      t.payloads = t.payloads.filter((p) => p.createdAt >= cut.payloads.getTime());
      t.metrics = t.metrics.filter((m) => m.minute >= cut.metrics.getTime());
      return {
        spans: before.spans - t.spans.length,
        payloads: before.payloads - t.payloads.length,
        metrics: before.metrics - t.metrics.length,
      };
    },
  };

  settings: Store["settings"] = {
    get: async (): Promise<AppSettings> => {
      return structuredClone(this.state.settings);
    },

    update: async (patch: UpdateSettingsPatch): Promise<AppSettings> => {
      const s = this.state.settings;
      if (patch.maxTurns !== undefined) s.maxTurns = patch.maxTurns;
      if (patch.maxConsecutiveFailedTurns !== undefined) {
        s.maxConsecutiveFailedTurns = patch.maxConsecutiveFailedTurns;
      }
      if (patch.fullTurnsKept !== undefined) {
        s.fullTurnsKept = patch.fullTurnsKept;
      }
      if (patch.contextTokenBudget !== undefined) {
        s.contextTokenBudget = patch.contextTokenBudget;
      }
      if (patch.retrievalTokenBudget !== undefined) {
        s.retrievalTokenBudget = patch.retrievalTokenBudget;
      }
      if (patch.conversationIdleHours !== undefined) {
        s.conversationIdleHours = patch.conversationIdleHours;
      }
      if (patch.phoneCallbackThresholdSeconds !== undefined) {
        s.phoneCallbackThresholdSeconds = patch.phoneCallbackThresholdSeconds;
      }
      if (patch.approvalTimeoutSeconds !== undefined) {
        s.approvalTimeoutSeconds = patch.approvalTimeoutSeconds;
      }
      if (patch.handoffTimeoutSeconds !== undefined) {
        s.handoffTimeoutSeconds = patch.handoffTimeoutSeconds;
      }
      if (patch.approvalMaxAttempts !== undefined) {
        s.approvalMaxAttempts = patch.approvalMaxAttempts;
      }
      if (patch.memoryEnabled !== undefined) {
        s.memoryEnabled = patch.memoryEnabled;
      }
      if (patch.retrievalWeights !== undefined) {
        s.retrievalWeights = {
          ...s.retrievalWeights,
          ...patch.retrievalWeights,
        };
      }
      s.updatedAt = new Date().toISOString();
      return structuredClone(s);
    },
  };

  modelSettings: Store["modelSettings"] = {
    load: async (): Promise<StoredModelSettings> => {
      const { roles, limits, timeZone, updatedAt } = this.state.modelSettings;
      const times = [updatedAt, ...this.state.modelProviders.map((p) => p.updatedAt)];
      return structuredClone({
        providers: [...this.state.modelProviders].sort((a, b) => Number(b.builtin) - Number(a.builtin)),
        roles,
        limits,
        timeZone,
        updatedAt: times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)),
      });
    },

    saveProvider: async (input: SaveProviderInput): Promise<StoredProvider> => {
      const now = new Date().toISOString();
      const existing = this.state.modelProviders.findIndex((p) => p.id === input.id);
      const row: StoredProvider = {
        ...structuredClone(input),
        createdAt: existing >= 0 ? this.state.modelProviders[existing].createdAt : now,
        updatedAt: now,
      };
      if (existing >= 0) this.state.modelProviders[existing] = row;
      else this.state.modelProviders.push(row);
      return structuredClone(row);
    },

    deleteProvider: async (id: ProviderId): Promise<boolean> => {
      const before = this.state.modelProviders.length;
      this.state.modelProviders = this.state.modelProviders.filter((p) => p.id !== id);
      if (this.state.modelProviders.length === before) return false;
      this.state.modelSettings.updatedAt = new Date().toISOString();
      return true;
    },

    saveRoles: async (roles: RoleAssignment[]): Promise<void> => {
      this.state.modelSettings.roles = structuredClone(roles);
      this.state.modelSettings.updatedAt = new Date().toISOString();
    },

    saveLimits: async (limits: AgentLimits): Promise<void> => {
      this.state.modelSettings.limits = structuredClone(limits);
      this.state.modelSettings.updatedAt = new Date().toISOString();
    },

    saveTimeZone: async (timeZone: string): Promise<void> => {
      this.state.modelSettings.timeZone = timeZone;
      this.state.modelSettings.updatedAt = new Date().toISOString();
    },
  };

  private ensureAuthSecrets(): AuthSecretRecord {
    if (!this.state.authSecrets) {
      this.state.authSecrets = {
        passcodeHash: null,
        totpEncryptedSecret: null,
        fallbackCodeHash: null,
        fallbackCodeExpiresAt: null,
        updatedAt: new Date().toISOString(),
      };
    }
    return this.state.authSecrets;
  }
}
