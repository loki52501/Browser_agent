import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { isUuid, type UserId } from "../accounts";
import { pgModelSettings } from "./pgModelSettings";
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
  KnowledgeType,
  LlmCallPurpose,
  LlmCallRecord,
  MessageRecord,
  MessageRole,
  OutboxRecord,
  OutboxStatus,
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
} from "../types";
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
  KnowledgeStatsDelta,
  SkillStatsDelta,
  Store,
  UpdateKnowledgePatch,
  UpdatePersonaPreferencePatch,
  UpdateSettingsPatch,
  UpdateTaskStatusExtra,
  UpsertCallInput,
} from "./Store";
import { createPgTelemetry } from "./pgTelemetry";

interface DbRow {
  [column: string]: unknown;
}

interface TaskMeta {
  skillId: string | null;
  startedAt: string | null;
}

const ACTIVE_TASK_STATUSES_SQL = `('running', 'waiting_approval', 'waiting_handoff', 'waiting_user')`;
const RECOVERABLE_TASK_STATUSES_SQL = `('running', 'waiting_approval', 'waiting_handoff', 'waiting_user', 'queued')`;

function toIso(value: unknown, fallback?: Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return (fallback ?? new Date()).toISOString();
}

function toIsoParam(value?: string | Date | null, fallback?: Date): string | null {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return fallback ? fallback.toISOString() : null;
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIso(value);
}

function parseJsonValue<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function parseStringArrayFromText(value: unknown): string[] {
  if (value === null || value === undefined || value === "") {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((item) => String(item));
        }
      } catch {
        // Fall through to line-based parsing if raw text is not valid JSON.
      }
    }
    return trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  return [];
}

function mapConversation(row: DbRow): ConversationRecord {
  return {
    id: String(row.id),
    channel: row.channel as Channel,
    startedAt: toIso(row.started_at),
    lastMessageAt: toIso(row.last_message_at),
    endedAt: toNullableIso(row.ended_at),
  };
}

function roleToDirection(role: MessageRole): "in" | "out" {
  return role === "owner" ? "in" : "out";
}

function directionToRole(direction: unknown): MessageRole {
  return direction === "in" ? "owner" : "agent";
}

function mapMessage(row: DbRow): MessageRecord {
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    taskId: row.task_id ? String(row.task_id) : null,
    channel: row.channel as Channel,
    externalId:
      row.channel_message_id !== null && row.channel_message_id !== undefined
        ? String(row.channel_message_id)
        : null,
    role: directionToRole(row.direction),
    content: String(row.content),
    createdAt: toIso(row.created_at),
  };
}

function extractTaskCheckpointAndMeta(
  rawJson: unknown,
  status: TaskStatus,
  createdAt: string,
): { checkpoint: Checkpoint; meta: TaskMeta } {
  const raw = parseJsonValue<Record<string, unknown>>(rawJson, {});
  const rawMeta =
    raw.__taskMeta && typeof raw.__taskMeta === "object"
      ? (raw.__taskMeta as Record<string, unknown>)
      : null;

  const { __taskMeta: _ignored, ...rest } = raw;
  const checkpoint = rest as unknown as Checkpoint;

  const skillId =
    rawMeta && typeof rawMeta.skillId === "string" ? rawMeta.skillId : null;
  let startedAt: string | null = null;
  if (rawMeta && rawMeta.startedAt !== undefined) {
    startedAt = toNullableIso(rawMeta.startedAt);
  } else if (status === "running") {
    startedAt = createdAt;
  }

  return {
    checkpoint,
    meta: { skillId, startedAt },
  };
}

function encodeTaskCheckpoint(checkpoint: Checkpoint, meta: TaskMeta): string {
  return JSON.stringify({
    ...checkpoint,
    __taskMeta: meta,
  });
}

function mapTask(row: DbRow): TaskRecord {
  const status = row.status as TaskStatus;
  const createdAt = toIso(row.created_at);
  const { checkpoint, meta } = extractTaskCheckpointAndMeta(
    row.checkpoint_json,
    status,
    createdAt,
  );

  return {
    id: String(row.id),
    userId: String(row.user_id) as UserId,
    conversationId: String(row.conversation_id),
    channel: row.channel as Channel,
    mode: row.mode as TaskMode,
    goal: String(row.goal),
    status,
    checkpoint,
    pendingQuestion:
      row.pending_question !== null && row.pending_question !== undefined
        ? String(row.pending_question)
        : null,
    summary:
      row.summary !== null && row.summary !== undefined
        ? String(row.summary)
        : null,
    turnCount: Number(row.turn_count),
    consecutiveFailedTurns: Number(row.consecutive_failed_turns),
    skillId: meta.skillId,
    scope: row.scope === "lookup" ? "lookup" : "action",
    createdAt,
    startedAt: meta.startedAt,
    updatedAt: toIso(row.updated_at),
    finishedAt: toNullableIso(row.finished_at),
  };
}

function mapLlmCall(row: DbRow): LlmCallRecord {
  const responseJson = parseJsonValue<Record<string, unknown>>(
    row.response_json,
    {},
  );
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    turn: Number(row.turn),
    purpose: row.purpose as LlmCallPurpose,
    model: String(row.model),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    durationMs: Number(row.duration_ms),
    stopReason:
      typeof responseJson.stopReason === "string"
        ? responseJson.stopReason
        : null,
    responseText:
      typeof responseJson.responseText === "string"
        ? responseJson.responseText
        : null,
    createdAt: toIso(row.created_at),
  };
}

function mapToolCall(row: DbRow): ToolCallRecord {
  const args = parseJsonValue<Record<string, unknown>>(row.args_json, {});
  const rawResult = parseJsonValue<Record<string, unknown>>(
    row.result_json,
    {},
  );
  const hasEnvelope =
    Object.prototype.hasOwnProperty.call(rawResult, "resultText") ||
    Object.prototype.hasOwnProperty.call(rawResult, "resultJson") ||
    Object.prototype.hasOwnProperty.call(rawResult, "llmCallId");

  const resultText = hasEnvelope
    ? String(rawResult.resultText ?? "")
    : JSON.stringify(rawResult);
  const resultJson = hasEnvelope
    ? ((rawResult.resultJson as Record<string, unknown> | null) ?? null)
    : rawResult;
  const llmCallId =
    hasEnvelope && typeof rawResult.llmCallId === "string"
      ? rawResult.llmCallId
      : null;

  return {
    id: String(row.id),
    taskId: String(row.task_id),
    llmCallId,
    turn: Number(row.turn),
    toolName: String(row.tool_name),
    args,
    resultText,
    resultJson,
    isError: row.status === "error",
    screenshotPath:
      row.screenshot_path !== null && row.screenshot_path !== undefined
        ? String(row.screenshot_path)
        : null,
    durationMs: Number(row.duration_ms),
    createdAt: toIso(row.created_at),
    ...(row.parent_tool_call_id ? { parentToolCallId: String(row.parent_tool_call_id) } : {}),
  };
}

function mapApproval(row: DbRow): ApprovalRecord {
  const rawStep = parseJsonValue<Record<string, unknown>>(row.step_json, {});
  const { __toolCallId, ...stepRest } = rawStep;
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    toolCallId: typeof __toolCallId === "string" ? __toolCallId : null,
    level: row.level as ApprovalRecord["level"],
    status: row.status as ApprovalStatus,
    step: stepRest as unknown as Step,
    site: String(row.site),
    summary: String(row.summary),
    tokenHash: String(row.token_hash),
    failedAttempts: Number(row.failed_attempts),
    expiresAt: toIso(row.expires_at),
    resolvedAt: toNullableIso(row.resolved_at),
    usedAt: toNullableIso(row.used_at),
    facts:
      row.facts_json !== null && row.facts_json !== undefined
        ? parseJsonValue<GateDecisionRecord | null>(row.facts_json, null)
        : null,
    createdAt: toIso(row.created_at),
  };
}

function mapHandoff(row: DbRow): HandoffRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    toolCallId: null,
    status: row.status as HandoffStatus,
    reason: String(row.reason),
    url: String(row.url),
    tokenHash: String(row.token_hash),
    expiresAt: toIso(row.expires_at),
    resolvedAt: toNullableIso(row.resolved_at),
    createdAt: toIso(row.created_at),
  };
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function mapCall(row: DbRow, statusOverride?: string): CallRecord {
  const createdAt = toIso(row.created_at);
  const endedAt = toNullableIso(row.ended_at);
  return {
    id: String(row.id),
    vapiCallId: String(row.vapi_call_id),
    conversationId: row.conversation_id ? String(row.conversation_id) : null,
    taskId: row.task_id ? String(row.task_id) : null,
    direction: row.direction as CallRecord["direction"],
    controlUrl:
      row.control_url !== null && row.control_url !== undefined
        ? String(row.control_url)
        : null,
    status: statusOverride ?? (endedAt !== null ? "ended" : "active"),
    startedAt: toNullableIso(row.started_at) ?? createdAt,
    endedAt,
    endedReason:
      row.ended_reason !== null && row.ended_reason !== undefined
        ? String(row.ended_reason)
        : null,
    transcript:
      row.transcript !== null && row.transcript !== undefined
        ? String(row.transcript)
        : null,
    voiceProvider: row.voice_provider ? String(row.voice_provider) : null,
    activeSeconds: numberOrNull(row.active_seconds),
    standbySeconds: numberOrNull(row.standby_seconds),
    costUsd: numberOrNull(row.cost_usd),
    createdAt,
    updatedAt: endedAt ?? createdAt,
  };
}

function mapOutbox(row: DbRow): OutboxRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id) as UserId,
    taskId: row.task_id ? String(row.task_id) : null,
    conversationId: row.conversation_id ? String(row.conversation_id) : null,
    channel: row.channel as Channel,
    kind: String(row.kind),
    payload: parseJsonValue<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as OutboxStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: toIso(row.next_attempt_at),
    lastError:
      row.last_error !== null && row.last_error !== undefined
        ? String(row.last_error)
        : null,
    sentAt: toNullableIso(row.sent_at),
    createdAt: toIso(row.created_at),
  };
}

function mapEpisode(row: DbRow): EpisodeRecord {
  const rawMessageIds = parseJsonValue<unknown>(row.message_ids_json, []);
  let messageIds: string[] = [];
  let linkedTaskEpisodeIds: string[] = [];
  if (Array.isArray(rawMessageIds)) {
    messageIds = rawMessageIds.map((id) => String(id));
  } else if (rawMessageIds && typeof rawMessageIds === "object") {
    const obj = rawMessageIds as Record<string, unknown>;
    if (Array.isArray(obj.messageIds)) {
      messageIds = obj.messageIds.map((id) => String(id));
    }
    if (Array.isArray(obj.linkedTaskEpisodeIds)) {
      linkedTaskEpisodeIds = obj.linkedTaskEpisodeIds.map((id) => String(id));
    }
  }

  const goalStr =
    row.goal !== null && row.goal !== undefined ? String(row.goal) : "";
  const statusStr =
    row.status !== null && row.status !== undefined ? String(row.status) : "";

  return {
    id: String(row.id),
    kind: row.kind as EpisodeKind,
    conversationId: String(row.conversation_id),
    taskId: row.task_id ? String(row.task_id) : null,
    channel: row.channel as Channel,
    goal: goalStr.length > 0 ? goalStr : null,
    sites: parseJsonValue<string[]>(row.sites_json, []),
    status: statusStr.length > 0 ? statusStr : null,
    turns:
      row.turns !== null && row.turns !== undefined ? Number(row.turns) : null,
    durationMs:
      row.duration_ms !== null && row.duration_ms !== undefined
        ? Number(row.duration_ms)
        : null,
    whatWorked: parseStringArrayFromText(row.what_worked),
    whatFailed: parseStringArrayFromText(row.what_failed),
    summary: String(row.summary),
    ownerFeedback:
      row.owner_grade !== null && row.owner_grade !== undefined
        ? String(row.owner_grade)
        : null,
    linkedTaskEpisodeIds,
    messageIds,
    createdAt: toIso(row.created_at),
  };
}

function mapKnowledgeEntry(row: DbRow): KnowledgeEntry {
  return {
    id: String(row.id),
    type: row.entry_type as KnowledgeType,
    text: String(row.text),
    site:
      row.site !== null && row.site !== undefined ? String(row.site) : null,
    pageTypes: parseJsonValue<PageType[]>(row.page_types_json, []),
    phases: parseJsonValue<TaskPhase[]>(row.phases_json, []),
    requiredTags: parseJsonValue<SignatureTag[]>(row.required_tags_json, []),
    boostTags: parseJsonValue<SignatureTag[]>(row.boost_tags_json, []),
    timesRetrieved: Number(row.times_retrieved),
    timesUsed: Number(row.times_used),
    timesHelped: Number(row.times_helped),
    timesFailed: Number(row.times_failed),
    confidence: Number(row.confidence),
    lastUsedAt: toNullableIso(row.last_used_at),
    active: Boolean(row.active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function parseSnapshotText(
  rawText: unknown,
  fallbackConfidence: unknown,
): Record<string, unknown> | null {
  if (rawText === null || rawText === undefined) {
    return null;
  }
  const text = String(rawText);
  if (text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to wrapping raw text if not JSON.
    }
  }
  return {
    text,
    confidence:
      fallbackConfidence !== null && fallbackConfidence !== undefined
        ? Number(fallbackConfidence)
        : undefined,
  };
}

function mapKnowledgeHistory(row: DbRow): KnowledgeHistoryRecord {
  const prev = parseSnapshotText(row.previous_text, row.previous_confidence);
  const next = parseSnapshotText(row.new_text, row.new_confidence) ?? {};
  return {
    id: String(row.id),
    entryId: String(row.entry_id),
    action: row.action as KnowledgeHistoryRecord["action"],
    previousSnapshot: prev,
    newSnapshot: next,
    reason:
      row.reason !== null && row.reason !== undefined ? String(row.reason) : "",
    proposedBy: (row.proposed_by ?? "system") as KnowledgeProposer,
    taskId: row.task_id ? String(row.task_id) : null,
    createdAt: toIso(row.created_at),
  };
}

function mapSkill(row: DbRow): SkillRecord {
  const pageTypesMeta = parseJsonValue<unknown>(row.page_types_json, []);
  let sourceTaskId: string | null = null;
  if (
    pageTypesMeta &&
    typeof pageTypesMeta === "object" &&
    !Array.isArray(pageTypesMeta)
  ) {
    const metaObj = pageTypesMeta as Record<string, unknown>;
    if (typeof metaObj.sourceTaskId === "string") {
      sourceTaskId = metaObj.sourceTaskId;
    }
  }

  return {
    id: String(row.id),
    name: String(row.name),
    goalPattern: String(row.goal_pattern),
    site: row.site !== null && row.site !== undefined ? String(row.site) : "",
    parameters: parseJsonValue<SkillParameter[]>(row.parameters_json, []),
    steps: parseJsonValue<SkillStepTemplate[]>(row.steps_json, []),
    timesRetrieved: Number(row.times_retrieved),
    timesUsed: Number(row.times_used),
    timesHelped: Number(row.times_helped),
    confidence: Number(row.confidence),
    lastUsedAt: toNullableIso(row.last_used_at),
    sourceTaskId,
    active: Boolean(row.active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapPersonaFact(row: DbRow): PersonaFact {
  return {
    key: String(row.fact_key),
    value: String(row.fact_value),
    source: String(row.source),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapPersonaPreference(row: DbRow): PersonaPreference {
  const rawMeta = parseJsonValue<unknown>(row.contradiction_history_json, []);
  let category = String(row.key);
  if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
    const obj = rawMeta as Record<string, unknown>;
    if (typeof obj.category === "string") {
      category = obj.category;
    }
  }
  return {
    id: String(row.id),
    category,
    preference: String(row.description),
    site:
      row.site !== null && row.site !== undefined ? String(row.site) : null,
    evidenceTaskIds: parseJsonValue<string[]>(row.evidence_task_ids_json, []),
    confidence: Number(row.confidence),
    observationCount: Number(row.confirmations),
    lastSeenAt: toIso(row.last_seen_at),
    active: Boolean(row.active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapRetrievalLog(row: DbRow): RetrievalLogRecord {
  const rawSig = parseJsonValue<Record<string, unknown>>(
    row.signature_json,
    {},
  );
  const { __mode, ...sigRest } = rawSig;
  const query =
    row.query_text !== null && row.query_text !== undefined
      ? String(row.query_text)
      : null;
  const mode: "turn" | "recall" =
    __mode === "recall" || __mode === "turn"
      ? __mode
      : query !== null
        ? "recall"
        : "turn";

  return {
    id: String(row.id),
    taskId: String(row.task_id),
    turn: Number(row.turn),
    mode,
    query,
    signature: sigRest as unknown as PageSignature,
    topCandidates: parseJsonValue<RetrievalCandidateScore[]>(
      row.top_candidates_json,
      [],
    ),
    packedItemIds: parseJsonValue<string[]>(row.packed_ids, []),
    totalTokens: Number(row.tokens_used),
    createdAt: toIso(row.created_at),
  };
}

function mapAuthSecrets(row: DbRow): AuthSecretRecord {
  return {
    passcodeHash:
      row.approval_passcode_hash !== null && row.approval_passcode_hash !== undefined
        ? String(row.approval_passcode_hash)
        : null,
    totpEncryptedSecret:
      row.totp_secret_enc !== null && row.totp_secret_enc !== undefined
        ? String(row.totp_secret_enc)
        : null,
    fallbackCodeHash:
      row.email_fallback_hash !== null && row.email_fallback_hash !== undefined
        ? String(row.email_fallback_hash)
        : null,
    fallbackCodeExpiresAt: toNullableIso(row.email_fallback_expires_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** The approval secrets live on one user's row: the all-users store has none to change. */
function userRow(res: QueryResult<DbRow>): DbRow {
  if (!res.rows[0]) throw new Error("Approval secrets belong to one user: use that user's store.");
  return res.rows[0];
}

function mapSettings(row: DbRow): AppSettings {
  const rawWeights = parseJsonValue<Record<string, unknown>>(
    row.retrieval_weights_json,
    {},
  );
  const { __memoryEnabled, ...weightsRest } = rawWeights;
  const memoryEnabled =
    typeof __memoryEnabled === "boolean" ? __memoryEnabled : true;

  return {
    id: Number(row.id),
    maxTurns: Number(row.max_turns),
    maxConsecutiveFailedTurns: Number(row.max_consecutive_failed_turns),
    fullTurnsKept: Number(row.full_turns_in_context),
    contextTokenBudget: Number(row.max_prompt_tokens),
    retrievalTokenBudget: Number(row.retrieval_token_budget),
    conversationIdleHours: Number(row.conversation_idle_hours),
    phoneCallbackThresholdSeconds: Number(row.phone_callback_threshold_sec),
    approvalTimeoutSeconds: Math.round(Number(row.approval_timeout_ms) / 1000),
    handoffTimeoutSeconds: Math.round(Number(row.handoff_timeout_ms) / 1000),
    approvalMaxAttempts: Number(row.approval_max_attempts),
    memoryEnabled,
    retrievalWeights: weightsRest as unknown as RetrievalWeights,
    updatedAt: toIso(row.updated_at),
  };
}

/** The role every app connection runs as: no superuser, no BYPASSRLS (migration 010). */
export const APP_DB_ROLE = "agent_rls";

/**
 * Which rows a store reads and writes: one user's harness, or every user's for the work that
 * crosses users on purpose (the one task queue, token pages, the outbox worker, the admin monitor).
 */
export type StoreScope = UserId | "all";

/**
 * SQL marks its user with `:user`. In a user's store, `user_id = :user` filters and a bare `:user`
 * writes that user. In the all-users store the filter is dropped and a bare `:user` is NULL, so an
 * insert that names no user fails on the NOT NULL column instead of landing on someone.
 */
const USER_FILTER = /(?:\b[a-z_]+\.)?user_id = :user\b/g;
const USER_MARK = /(?<!:):user\b/g;

export function scopeSql(text: string, values: readonly unknown[] | undefined, scope: StoreScope): { text: string; values: unknown[] | undefined } {
  if (!text.includes(":user")) return { text, values: values as unknown[] | undefined };
  if (scope === "all") return { text: text.replace(USER_FILTER, "TRUE").replace(USER_MARK, "NULL"), values: values as unknown[] | undefined };
  const all = [...(values ?? []), scope];
  return { text: text.replace(USER_MARK, `$${all.length}::uuid`), values: all };
}

export interface PgStores {
  /** One user's harness: every query filters on that user, and the connection itself is that user's under RLS. */
  forUser(userId: UserId): PgStore;
  /** Every user's rows (connection setting app.all_users = on). */
  readonly all: PgStore;
  /** The all-users connection pool, for stores outside the harness (accounts). */
  readonly allPool: Pool;
  close(): Promise<void>;
}

export interface PgStoresConfig {
  connectionString: string;
  /** Extra startup options (tests add a search_path). */
  options?: string;
  /** Connect as the RLS role (default). Admin scripts pass false and keep the superuser. */
  appRole?: boolean;
  /** Connections per user (default 3); a user's pool closes its idle ones after 10 s. */
  maxPerUser?: number;
}

/**
 * One pool per user, each connection started as that user (`-c app.user_id=...`), so a query costs
 * one round trip, as before, and a connection can never carry one user's setting into another's
 * query. The all-users pool is separate.
 */
export function createPgStores(config: PgStoresConfig): PgStores {
  const base = [config.options ?? "", config.appRole === false ? "" : `-c role=${APP_DB_ROLE}`].filter(Boolean).join(" ");
  const poolOf = (setting: string, max?: number) =>
    new Pool({ connectionString: config.connectionString, options: `${base} ${setting}`.trim(), ...(max ? { max, idleTimeoutMillis: 10_000 } : {}) });
  const allPool = poolOf("-c app.all_users=on");
  const users = new Map<UserId, PgStore>();
  return {
    all: new PgStore(allPool, "all"),
    allPool,
    forUser(userId) {
      let store = users.get(userId);
      if (!store) {
        if (!isUuid(userId)) throw new Error("A user id is a UUID.");
        store = new PgStore(poolOf(`-c app.user_id=${userId}`, config.maxPerUser ?? 3), userId);
        users.set(userId, store);
      }
      return store;
    },
    async close() {
      await Promise.all([allPool.end(), ...[...users.values()].map((s) => s.close())]);
    },
  };
}

/** The owner's id. The owner row exists from migration 009 on. */
export async function ownerUserId(pool: Pool): Promise<UserId> {
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM users WHERE role = 'owner'`);
  if (!rows[0]) throw new Error("No owner user: run the migrations first.");
  return rows[0].id as UserId;
}

/**
 * Postgres-backed `Store` implementation using plain parameterized SQL via `pg`, for one scope.
 */
export class PgStore implements Store {
  private readonly pool: Pool;
  readonly scope: StoreScope;
  private readonly txClient: PoolClient | null;
  private readonly savepointDepth: number;

  constructor(
    pool: Pool,
    scope: StoreScope,
    txClient: PoolClient | null = null,
    savepointDepth = 0,
  ) {
    this.pool = pool;
    this.scope = scope;
    this.txClient = txClient;
    this.savepointDepth = savepointDepth;
  }

  private query<R extends QueryResultRow = DbRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>> {
    const scoped = scopeSql(text, values, this.scope);
    if (this.txClient) {
      return this.txClient.query<R>(scoped.text, scoped.values);
    }
    return this.pool.query<R>(scoped.text, scoped.values);
  }

  async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    if (this.txClient) {
      const nextDepth = this.savepointDepth + 1;
      const savepoint = `sp_${nextDepth}`;
      await this.txClient.query(`SAVEPOINT ${savepoint}`);
      const nested = new PgStore(this.pool, this.scope, this.txClient, nextDepth);
      try {
        const result = await fn(nested);
        await this.txClient.query(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        try {
          await this.txClient.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        } catch {
          // Preserve the original error if rollback fails.
        }
        throw err;
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const txStore = new PgStore(this.pool, this.scope, client, 0);
      const result = await fn(txStore);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original error if rollback fails.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (!this.txClient) {
      await this.pool.end();
    }
  }

  conversations: Store["conversations"] = {
    getOrCreateActive: async (
      channel: Channel,
      idleHours: number,
      now?: Date,
    ): Promise<ConversationRecord> => {
      const current = now ?? new Date();
      const currentIso = current.toISOString();
      const idleMs = idleHours * 3600 * 1000;

      const openRes = await this.query<DbRow>(
        `SELECT * FROM conversations
         WHERE channel = $1 AND ended_at IS NULL AND user_id = :user
         ORDER BY last_message_at DESC
         LIMIT 1`,
        [channel],
      );

      if (openRes.rows.length > 0) {
        const openRow = openRes.rows[0];
        const lastMsgMs = Date.parse(toIso(openRow.last_message_at));
        if (current.getTime() - lastMsgMs < idleMs) {
          return mapConversation(openRow);
        }
        await this.query(
          `UPDATE conversations
           SET ended_at = $2, status = 'closed'
           WHERE id = $1 AND ended_at IS NULL AND user_id = :user`,
          [openRow.id, currentIso],
        );
      }

      const createdRes = await this.query<DbRow>(
        `INSERT INTO conversations (user_id, channel, started_at, last_message_at, status)
         VALUES (:user, $1, $2, $2, 'open')
         RETURNING *`,
        [channel, currentIso],
      );
      return mapConversation(createdRes.rows[0]);
    },

    close: async (
      id: string,
      endedAt?: Date,
    ): Promise<ConversationRecord | null> => {
      const ts = toIso(endedAt);
      const res = await this.query<DbRow>(
        `UPDATE conversations
         SET ended_at = $2, status = 'closed'
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, ts],
      );
      return res.rows[0] ? mapConversation(res.rows[0]) : null;
    },

    get: async (id: string): Promise<ConversationRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM conversations WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapConversation(res.rows[0]) : null;
    },

    listClosedWithoutEpisode: async (): Promise<ConversationRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT c.*
         FROM conversations c
         WHERE c.ended_at IS NOT NULL
           AND c.user_id = :user
           AND NOT EXISTS (
             SELECT 1 FROM episodes e
             WHERE e.conversation_id = c.id AND e.kind = 'conversation' AND e.user_id = :user
           )
         ORDER BY c.ended_at ASC`,
      );
      return res.rows.map(mapConversation);
    },
  };

  messages: Store["messages"] = {
    insertIdempotent: async (
      input: InsertMessageInput,
    ): Promise<{ message: MessageRecord; inserted: boolean }> => {
      const createdAt = toIsoParam(input.createdAt, new Date())!;
      const direction = roleToDirection(input.role);
      const externalId = input.externalId ?? null;

      if (externalId !== null) {
        const insertRes = await this.query<DbRow>(
          `INSERT INTO messages (
             user_id, conversation_id, task_id, channel, channel_message_id, direction, content, created_at
           )
           VALUES (:user, $1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (user_id, channel, channel_message_id) WHERE channel_message_id IS NOT NULL
           DO NOTHING
           RETURNING *`,
          [
            input.conversationId,
            input.taskId ?? null,
            input.channel,
            externalId,
            direction,
            input.content,
            createdAt,
          ],
        );

        if (insertRes.rows.length > 0) {
          await this.query(
            `UPDATE conversations
             SET last_message_at = GREATEST(last_message_at, $2::timestamptz)
             WHERE id = $1 AND user_id = :user`,
            [input.conversationId, createdAt],
          );
          return {
            message: mapMessage(insertRes.rows[0]),
            inserted: true,
          };
        }

        const existingRes = await this.query<DbRow>(
          `SELECT * FROM messages
           WHERE channel = $1 AND channel_message_id = $2 AND user_id = :user
           LIMIT 1`,
          [input.channel, externalId],
        );
        return {
          message: mapMessage(existingRes.rows[0]),
          inserted: false,
        };
      }

      const insertRes = await this.query<DbRow>(
        `INSERT INTO messages (
           user_id, conversation_id, task_id, channel, channel_message_id, direction, content, created_at
         )
         VALUES (:user, $1, $2, $3, NULL, $4, $5, $6)
         RETURNING *`,
        [
          input.conversationId,
          input.taskId ?? null,
          input.channel,
          direction,
          input.content,
          createdAt,
        ],
      );
      await this.query(
        `UPDATE conversations
         SET last_message_at = GREATEST(last_message_at, $2::timestamptz)
         WHERE id = $1 AND user_id = :user`,
        [input.conversationId, createdAt],
      );
      return {
        message: mapMessage(insertRes.rows[0]),
        inserted: true,
      };
    },

    listByConversation: async (
      conversationId: string,
    ): Promise<MessageRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM messages
         WHERE conversation_id = $1 AND user_id = :user
         ORDER BY created_at ASC`,
        [conversationId],
      );
      return res.rows.map(mapMessage);
    },

    listByTask: async (taskId: string): Promise<MessageRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM messages
         WHERE task_id = $1 AND user_id = :user
         ORDER BY created_at ASC`,
        [taskId],
      );
      return res.rows.map(mapMessage);
    },
  };

  tasks: Store["tasks"] = {
    create: async (input: CreateTaskInput): Promise<TaskRecord> => {
      const nowIso = new Date().toISOString();
      const checkpointJson = encodeTaskCheckpoint(input.checkpoint, {
        skillId: input.skillId ?? null,
        startedAt: input.status === "running" ? nowIso : null,
      });

      const res = await this.query<DbRow>(
        `INSERT INTO tasks (
           user_id, id, conversation_id, goal, mode, channel, status, checkpoint_json, scope, created_at, updated_at
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5, $6, $7::jsonb, $9, $8::timestamptz, $8::timestamptz
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.conversationId,
          input.goal,
          input.mode,
          input.channel,
          input.status,
          checkpointJson,
          nowIso,
          input.scope ?? "action",
        ],
      );
      return mapTask(res.rows[0]);
    },

    get: async (id: string): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tasks WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    getActive: async (): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tasks
         WHERE status IN ${ACTIVE_TASK_STATUSES_SQL} AND user_id = :user
         ORDER BY updated_at DESC
         LIMIT 1`,
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    getNextQueued: async (): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tasks
         WHERE status = 'queued' AND user_id = :user
         ORDER BY created_at ASC
         LIMIT 1`,
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    listRecoverable: async (): Promise<TaskRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tasks
         WHERE status IN ${RECOVERABLE_TASK_STATUSES_SQL} AND user_id = :user
         ORDER BY created_at ASC`,
      );
      return res.rows.map(mapTask);
    },

    listByConversation: async (conversationId: string): Promise<TaskRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tasks
         WHERE conversation_id = $1 AND user_id = :user
         ORDER BY created_at ASC`,
        [conversationId],
      );
      return res.rows.map(mapTask);
    },

    updateStatus: async (
      id: string,
      status: TaskStatus,
      extra?: UpdateTaskStatusExtra,
    ): Promise<TaskRecord | null> => {
      const hasPendingQuestion = extra?.pendingQuestion !== undefined;
      const hasSummary = extra?.summary !== undefined;
      const hasFinishedAt = extra?.finishedAt !== undefined;
      const hasStartedAt = extra?.startedAt !== undefined;
      const startedAtVal = hasStartedAt ? toIsoParam(extra?.startedAt) : null;
      const finishedAtVal = hasFinishedAt ? toIsoParam(extra?.finishedAt) : null;

      const res = await this.query<DbRow>(
        `UPDATE tasks
         SET
           status = $2,
           pending_question = CASE WHEN $3::boolean THEN $4 ELSE pending_question END,
           summary = CASE WHEN $5::boolean THEN $6 ELSE summary END,
           finished_at = CASE WHEN $7::boolean THEN $8::timestamptz ELSE finished_at END,
           checkpoint_json = CASE
             WHEN $9::boolean THEN jsonb_set(
               CASE
                 WHEN jsonb_typeof(checkpoint_json->'__taskMeta') = 'object' THEN checkpoint_json
                 ELSE checkpoint_json || '{"__taskMeta":{}}'::jsonb
               END,
               '{__taskMeta,startedAt}',
               CASE WHEN $10::text IS NULL THEN 'null'::jsonb ELSE to_jsonb($10::text) END,
               true
             )
             WHEN $2 = 'running' AND (checkpoint_json->'__taskMeta'->>'startedAt') IS NULL THEN jsonb_set(
               CASE
                 WHEN jsonb_typeof(checkpoint_json->'__taskMeta') = 'object' THEN checkpoint_json
                 ELSE checkpoint_json || '{"__taskMeta":{}}'::jsonb
               END,
               '{__taskMeta,startedAt}',
               to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
               true
             )
             ELSE checkpoint_json
           END,
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [
          id,
          status,
          hasPendingQuestion,
          extra?.pendingQuestion ?? null,
          hasSummary,
          extra?.summary ?? null,
          hasFinishedAt,
          finishedAtVal,
          hasStartedAt,
          startedAtVal,
        ],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    updateScope: async (
      taskId: string,
      scope: TaskScope,
    ): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE tasks SET scope = $2, updated_at = now() WHERE id = $1 AND user_id = :user RETURNING *`,
        [taskId, scope],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    updateCheckpoint: async (
      id: string,
      checkpoint: Checkpoint,
    ): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE tasks
         SET
           checkpoint_json = $2::jsonb || CASE
             WHEN checkpoint_json ? '__taskMeta'
               THEN jsonb_build_object('__taskMeta', checkpoint_json->'__taskMeta')
             ELSE '{}'::jsonb
           END,
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, JSON.stringify(checkpoint)],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    setPendingQuestion: async (
      id: string,
      question: string | null,
    ): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE tasks
         SET pending_question = $2, updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, question],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    incrementTurns: async (
      id: string,
      failedDelta: number,
    ): Promise<TaskRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE tasks
         SET
           turn_count = turn_count + 1,
           consecutive_failed_turns = GREATEST(0, consecutive_failed_turns + $2),
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, failedDelta],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },

    finish: async (
      id: string,
      status: TerminalTaskStatus,
      summary: string,
      finishedAt?: Date,
    ): Promise<TaskRecord | null> => {
      const ts = toIso(finishedAt);
      const res = await this.query<DbRow>(
        `UPDATE tasks
         SET status = $2, summary = $3, finished_at = $4, updated_at = $4
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, status, summary, ts],
      );
      return res.rows[0] ? mapTask(res.rows[0]) : null;
    },
  };

  llmCalls: Store["llmCalls"] = {
    append: async (input: AppendLlmCallInput): Promise<LlmCallRecord> => {
      const requestJson = JSON.stringify({
        turn: input.turn,
        purpose: input.purpose,
        model: input.model,
      });
      const responseJson = JSON.stringify({
        stopReason: input.stopReason ?? null,
        responseText: input.responseText ?? null,
      });

      const res = await this.query<DbRow>(
        `INSERT INTO llm_calls (
           user_id, id, task_id, turn, purpose, model, request_json, response_json,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.taskId,
          input.turn,
          input.purpose,
          input.model,
          requestJson,
          responseJson,
          input.inputTokens,
          input.outputTokens,
          input.cacheReadTokens,
          input.cacheWriteTokens,
          input.durationMs,
        ],
      );
      return mapLlmCall(res.rows[0]);
    },

    listByTask: async (taskId: string): Promise<LlmCallRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM llm_calls
         WHERE task_id = $1 AND user_id = :user
         ORDER BY turn ASC, created_at ASC`,
        [taskId],
      );
      return res.rows.map(mapLlmCall);
    },
  };

  toolCalls: Store["toolCalls"] = {
    append: async (input: AppendToolCallInput): Promise<ToolCallRecord> => {
      const resultEnvelope = JSON.stringify({
        resultText: input.resultText,
        resultJson: input.resultJson ?? null,
        llmCallId: input.llmCallId ?? null,
      });

      const res = await this.query<DbRow>(
        `INSERT INTO tool_calls (
           user_id, id, task_id, turn, tool_name, args_json, result_json, status, screenshot_path, duration_ms,
           parent_tool_call_id
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.taskId,
          input.turn,
          input.toolName,
          JSON.stringify(input.args),
          resultEnvelope,
          input.isError ? "error" : "ok",
          input.screenshotPath ?? null,
          input.durationMs,
          input.parentToolCallId ?? null,
        ],
      );
      return mapToolCall(res.rows[0]);
    },

    get: async (id: string): Promise<ToolCallRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tool_calls WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapToolCall(res.rows[0]) : null;
    },

    listByTask: async (taskId: string): Promise<ToolCallRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tool_calls
         WHERE task_id = $1 AND user_id = :user
         ORDER BY turn ASC, created_at ASC`,
        [taskId],
      );
      return res.rows.map(mapToolCall);
    },

    listByTurn: async (
      taskId: string,
      turn: number,
    ): Promise<ToolCallRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM tool_calls
         WHERE task_id = $1 AND turn = $2 AND user_id = :user
         ORDER BY created_at ASC`,
        [taskId, turn],
      );
      return res.rows.map(mapToolCall);
    },
  };

  approvals: Store["approvals"] = {
    create: async (input: CreateApprovalInput): Promise<ApprovalRecord> => {
      const stepPayload =
        input.toolCallId !== undefined && input.toolCallId !== null
          ? { ...input.step, __toolCallId: input.toolCallId }
          : input.step;

      const res = await this.query<DbRow>(
        `INSERT INTO approvals (
           user_id, id, task_id, level, status, site, action_label, summary, step_json, token_hash, expires_at, facts_json
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, 'pending', $4, $5, $6, $7::jsonb, $8, $9::timestamptz, $10::jsonb
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.taskId,
          input.level,
          input.site,
          input.step.action,
          input.summary,
          JSON.stringify(stepPayload),
          input.tokenHash,
          toIso(input.expiresAt),
          input.facts ? JSON.stringify(input.facts) : null,
        ],
      );
      return mapApproval(res.rows[0]);
    },

    get: async (id: string): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM approvals WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    getByTokenHash: async (
      tokenHash: string,
    ): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM approvals WHERE token_hash = $1 AND user_id = :user`,
        [tokenHash],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    getPendingForTask: async (
      taskId: string,
    ): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM approvals
         WHERE task_id = $1 AND status = 'pending' AND user_id = :user
         ORDER BY created_at DESC
         LIMIT 1`,
        [taskId],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    listPending: async (): Promise<ApprovalRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM approvals
         WHERE status = 'pending' AND user_id = :user
         ORDER BY created_at ASC`,
      );
      return res.rows.map(mapApproval);
    },

    incrementFailedAttempts: async (
      id: string,
      maxAttempts: number,
    ): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE approvals
         SET
           failed_attempts = failed_attempts + 1,
           status = CASE
             WHEN status = 'pending' AND failed_attempts + 1 >= $2 THEN 'locked'
             ELSE status
           END,
           resolved_at = CASE
             WHEN status = 'pending' AND failed_attempts + 1 >= $2 THEN now()
             ELSE resolved_at
           END
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, maxAttempts],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    approve: async (id: string): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE approvals
         SET status = 'approved', resolved_at = now()
         WHERE id = $1 AND status = 'pending' AND user_id = :user
         RETURNING *`,
        [id],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    deny: async (
      id: string,
      status: Extract<ApprovalStatus, "denied" | "expired" | "locked"> = "denied",
    ): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE approvals
         SET status = $2, resolved_at = now()
         WHERE id = $1 AND status = 'pending' AND user_id = :user
         RETURNING *`,
        [id, status],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },

    consumeApproved: async (id: string): Promise<ApprovalRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE approvals
         SET status = 'used', used_at = now()
         WHERE id = $1 AND status = 'approved' AND expires_at > now() AND user_id = :user
         RETURNING *`,
        [id],
      );
      return res.rows[0] ? mapApproval(res.rows[0]) : null;
    },
  };

  handoffs: Store["handoffs"] = {
    create: async (input: CreateHandoffInput): Promise<HandoffRecord> => {
      const res = await this.query<DbRow>(
        `INSERT INTO handoffs (
           user_id, id, task_id, reason, url, token_hash, status, expires_at
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5, 'pending', $6::timestamptz
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.taskId,
          input.reason,
          input.url,
          input.tokenHash,
          toIso(input.expiresAt),
        ],
      );
      return mapHandoff(res.rows[0]);
    },

    get: async (id: string): Promise<HandoffRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM handoffs WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapHandoff(res.rows[0]) : null;
    },

    getByTokenHash: async (
      tokenHash: string,
    ): Promise<HandoffRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM handoffs WHERE token_hash = $1 AND user_id = :user`,
        [tokenHash],
      );
      return res.rows[0] ? mapHandoff(res.rows[0]) : null;
    },

    getPendingForTask: async (
      taskId: string,
    ): Promise<HandoffRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM handoffs
         WHERE task_id = $1 AND status = 'pending' AND user_id = :user
         ORDER BY created_at DESC
         LIMIT 1`,
        [taskId],
      );
      return res.rows[0] ? mapHandoff(res.rows[0]) : null;
    },

    listPending: async (): Promise<HandoffRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM handoffs
         WHERE status = 'pending' AND user_id = :user
         ORDER BY created_at ASC`,
      );
      return res.rows.map(mapHandoff);
    },

    resolve: async (
      id: string,
      status: Exclude<HandoffStatus, "pending">,
    ): Promise<HandoffRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE handoffs
         SET status = $2, resolved_at = now()
         WHERE id = $1 AND status = 'pending' AND user_id = :user
         RETURNING *`,
        [id, status],
      );
      return res.rows[0] ? mapHandoff(res.rows[0]) : null;
    },
  };

  calls: Store["calls"] = {
    upsertCall: async (input: UpsertCallInput): Promise<CallRecord> => {
      const hasConv = input.conversationId !== undefined;
      const hasTask = input.taskId !== undefined;
      const hasControl = input.controlUrl !== undefined;
      const startedAt = toIsoParam(input.startedAt, new Date())!;

      const res = await this.query<DbRow>(
        `INSERT INTO calls (
           user_id, vapi_call_id, conversation_id, task_id, direction, control_url, started_at
         )
         VALUES (:user, $1, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (vapi_call_id) DO UPDATE SET
           conversation_id = CASE WHEN $7::boolean THEN $2 ELSE calls.conversation_id END,
           task_id = CASE WHEN $8::boolean THEN $3 ELSE calls.task_id END,
           direction = EXCLUDED.direction,
           control_url = CASE WHEN $9::boolean THEN $5 ELSE calls.control_url END
         WHERE calls.user_id = :user
         RETURNING *`,
        [
          input.vapiCallId,
          input.conversationId ?? null,
          input.taskId ?? null,
          input.direction,
          input.controlUrl ?? null,
          startedAt,
          hasConv,
          hasTask,
          hasControl,
        ],
      );
      if (!res.rows[0]) throw new Error(`Call ${input.vapiCallId} belongs to another user.`);
      return mapCall(res.rows[0], input.status);
    },

    getByVapiCallId: async (vapiCallId: string): Promise<CallRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM calls WHERE vapi_call_id = $1 AND user_id = :user`,
        [vapiCallId],
      );
      return res.rows[0] ? mapCall(res.rows[0]) : null;
    },

    listByConversation: async (conversationId: string): Promise<CallRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM calls
         WHERE conversation_id = $1 AND user_id = :user
         ORDER BY started_at ASC`,
        [conversationId],
      );
      return res.rows.map((row) => mapCall(row));
    },

    updateEndReport: async (
      vapiCallId: string,
      endedAt: string | Date,
      endedReason: string,
      transcript: string,
    ): Promise<CallRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE calls
         SET ended_at = $2::timestamptz, ended_reason = $3, transcript = $4
         WHERE vapi_call_id = $1 AND user_id = :user
         RETURNING *`,
        [vapiCallId, toIso(endedAt), endedReason, transcript],
      );
      return res.rows[0] ? mapCall(res.rows[0], "ended") : null;
    },

    recordUsage: async (vapiCallId: string, usage: CallUsage): Promise<CallRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE calls
         SET voice_provider = $2, active_seconds = $3, standby_seconds = $4, cost_usd = $5
         WHERE vapi_call_id = $1 AND user_id = :user
         RETURNING *`,
        [vapiCallId, usage.provider, usage.activeSeconds, usage.standbySeconds, usage.costUsd],
      );
      return res.rows[0] ? mapCall(res.rows[0]) : null;
    },
  };

  outbox: Store["outbox"] = {
    enqueue: async (input: EnqueueOutboxInput): Promise<OutboxRecord> => {
      const nextAttemptAt = toIsoParam(input.nextAttemptAt, new Date())!;
      const res = await this.query<DbRow>(
        `INSERT INTO outbox (
           user_id, id, task_id, conversation_id, channel, kind, payload_json, status, max_attempts, next_attempt_at
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5, $6::jsonb, 'pending', $7, $8::timestamptz
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.taskId ?? null,
          input.conversationId ?? null,
          input.channel,
          input.kind,
          JSON.stringify(input.payload),
          input.maxAttempts ?? 3,
          nextAttemptAt,
        ],
      );
      return mapOutbox(res.rows[0]);
    },

    claimPending: async (limit: number, now?: Date): Promise<OutboxRecord[]> => {
      const cutoff = (now ?? new Date()).toISOString();
      const res = await this.query<DbRow>(
        `SELECT *
         FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= $1::timestamptz AND user_id = :user
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [cutoff, limit],
      );
      return res.rows.map(mapOutbox);
    },

    markSent: async (
      id: string,
      sentAt?: Date,
    ): Promise<OutboxRecord | null> => {
      const ts = toIso(sentAt);
      const res = await this.query<DbRow>(
        `UPDATE outbox
         SET status = 'sent', sent_at = $2::timestamptz
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, ts],
      );
      return res.rows[0] ? mapOutbox(res.rows[0]) : null;
    },

    markRetryOrFailed: async (
      id: string,
      nextAttemptAt: string | Date,
      lastError: string,
      failed = false,
    ): Promise<OutboxRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE outbox
         SET
           attempts = attempts + 1,
           next_attempt_at = $2::timestamptz,
           last_error = $3,
           status = CASE
             WHEN $4::boolean OR attempts + 1 >= max_attempts THEN 'failed'
             ELSE status
           END
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, toIso(nextAttemptAt), lastError, failed],
      );
      return res.rows[0] ? mapOutbox(res.rows[0]) : null;
    },

    listByTask: async (taskId: string): Promise<OutboxRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM outbox
         WHERE task_id = $1 AND user_id = :user
         ORDER BY created_at ASC`,
        [taskId],
      );
      return res.rows.map(mapOutbox);
    },
  };

  episodes: Store["episodes"] = {
    create: async (input: CreateEpisodeInput): Promise<EpisodeRecord> => {
      const linked = input.linkedTaskEpisodeIds ?? [];
      const msgs = input.messageIds ?? [];
      const messageIdsJson =
        linked.length > 0
          ? JSON.stringify({ messageIds: msgs, linkedTaskEpisodeIds: linked })
          : JSON.stringify(msgs);

      const whatWorkedText =
        input.whatWorked && input.whatWorked.length > 0
          ? JSON.stringify(input.whatWorked)
          : null;
      const whatFailedText =
        input.whatFailed && input.whatFailed.length > 0
          ? JSON.stringify(input.whatFailed)
          : null;

      const res = await this.query<DbRow>(
        `INSERT INTO episodes (
           user_id, id, kind, conversation_id, task_id, channel, goal, sites_json,
           status, turns, duration_ms, what_worked, what_failed, summary,
           message_ids_json, owner_grade
         )
         VALUES (
           :user, COALESCE($1::uuid, gen_random_uuid()),
           $2, $3, $4, $5, $6, $7::jsonb,
           $8, $9, $10, $11, $12, $13,
           $14::jsonb, $15
         )
         RETURNING *`,
        [
          input.id ?? null,
          input.kind,
          input.conversationId,
          input.taskId ?? null,
          input.channel,
          input.goal ?? "",
          JSON.stringify(input.sites ?? []),
          input.status ?? "",
          input.turns ?? 0,
          input.durationMs ?? 0,
          whatWorkedText,
          whatFailedText,
          input.summary,
          messageIdsJson,
          input.ownerFeedback ?? null,
        ],
      );
      return mapEpisode(res.rows[0]);
    },

    get: async (id: string): Promise<EpisodeRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM episodes WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapEpisode(res.rows[0]) : null;
    },

    search: async (
      query: string,
      kind?: EpisodeKind,
      limit = 10,
    ): Promise<EpisodeRecord[]> => {
      const trimmed = query.trim();
      if (trimmed.length === 0) {
        const res = await this.query<DbRow>(
          `SELECT * FROM episodes
           WHERE ($1::text IS NULL OR kind = $1) AND user_id = :user
           ORDER BY created_at DESC
           LIMIT $2`,
          [kind ?? null, limit],
        );
        return res.rows.map(mapEpisode);
      }

      const res = await this.query<DbRow>(
        `SELECT *,
           ts_rank(search_tsv, plainto_tsquery('english', $1)) AS rank
         FROM episodes
         WHERE ($2::text IS NULL OR kind = $2) AND user_id = :user
           AND (
             search_tsv @@ plainto_tsquery('english', $1)
             OR goal ILIKE '%' || $1 || '%'
             OR summary ILIKE '%' || $1 || '%'
           )
         ORDER BY
           (search_tsv @@ plainto_tsquery('english', $1)) DESC,
           rank DESC,
           created_at DESC
         LIMIT $3`,
        [trimmed, kind ?? null, limit],
      );
      return res.rows.map(mapEpisode);
    },

    listRecent: async (limit: number): Promise<EpisodeRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM episodes
         WHERE user_id = :user
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit],
      );
      return res.rows.map(mapEpisode);
    },

    setOwnerFeedback: async (
      id: string,
      feedback: string,
    ): Promise<EpisodeRecord | null> => {
      const res = await this.query<DbRow>(
        `UPDATE episodes
         SET owner_grade = $2
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [id, feedback],
      );
      return res.rows[0] ? mapEpisode(res.rows[0]) : null;
    },
  };

  knowledge: Store["knowledge"] = {
    create: async (input: CreateKnowledgeInput): Promise<KnowledgeEntry> => {
      return this.transaction(async (tx) => {
        const pgTx = tx as PgStore;
        const entryRes = await pgTx.query<DbRow>(
          `INSERT INTO knowledge_entries (
             user_id, entry_type, site, page_types_json, phases_json,
             required_tags_json, boost_tags_json, text, confidence
           )
           VALUES (:user, $1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)
           RETURNING *`,
          [
            input.type,
            input.site ?? null,
            JSON.stringify(input.pageTypes ?? []),
            JSON.stringify(input.phases ?? []),
            JSON.stringify(input.requiredTags ?? []),
            JSON.stringify(input.boostTags ?? []),
            input.text,
            input.confidence ?? 0.3,
          ],
        );
        const entry = mapKnowledgeEntry(entryRes.rows[0]);

        await pgTx.query(
          `INSERT INTO knowledge_history (
             user_id, entry_id, task_id, action, previous_text, new_text,
             previous_confidence, new_confidence, reason, proposed_by
           )
           VALUES (:user, $1, $2, 'create', NULL, $3, NULL, $4, $5, $6)`,
          [
            entry.id,
            input.taskId ?? null,
            JSON.stringify(entry),
            entry.confidence,
            input.reason ?? "created",
            input.proposedBy ?? "system",
          ],
        );

        return entry;
      });
    },

    update: async (
      id: string,
      patch: UpdateKnowledgePatch,
      reason: string,
      proposedBy: KnowledgeProposer,
      taskId?: string | null,
    ): Promise<KnowledgeEntry | null> => {
      return this.transaction(async (tx) => {
        const pgTx = tx as PgStore;
        const existingRes = await pgTx.query<DbRow>(
          `SELECT * FROM knowledge_entries WHERE id = $1 AND user_id = :user FOR UPDATE`,
          [id],
        );
        if (existingRes.rows.length === 0) {
          return null;
        }
        const prevEntry = mapKnowledgeEntry(existingRes.rows[0]);
        const nextText = patch.text ?? prevEntry.text;
        const nextSite =
          patch.site !== undefined ? patch.site : prevEntry.site;
        const nextPageTypes = patch.pageTypes ?? prevEntry.pageTypes;
        const nextPhases = patch.phases ?? prevEntry.phases;
        const nextRequiredTags = patch.requiredTags ?? prevEntry.requiredTags;
        const nextBoostTags = patch.boostTags ?? prevEntry.boostTags;
        const nextConfidence = patch.confidence ?? prevEntry.confidence;
        const nextActive = patch.active ?? prevEntry.active;

        const updatedRes = await pgTx.query<DbRow>(
          `UPDATE knowledge_entries
           SET
             text = $2,
             site = $3,
             page_types_json = $4::jsonb,
             phases_json = $5::jsonb,
             required_tags_json = $6::jsonb,
             boost_tags_json = $7::jsonb,
             confidence = $8,
             active = $9,
             updated_at = now()
           WHERE id = $1 AND user_id = :user
           RETURNING *`,
          [
            id,
            nextText,
            nextSite,
            JSON.stringify(nextPageTypes),
            JSON.stringify(nextPhases),
            JSON.stringify(nextRequiredTags),
            JSON.stringify(nextBoostTags),
            nextConfidence,
            nextActive,
          ],
        );
        const updatedEntry = mapKnowledgeEntry(updatedRes.rows[0]);
        const action =
          patch.active === false && prevEntry.active ? "deactivate" : "update";

        await pgTx.query(
          `INSERT INTO knowledge_history (
             user_id, entry_id, task_id, action, previous_text, new_text,
             previous_confidence, new_confidence, reason, proposed_by
           )
           VALUES (:user, $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            id,
            taskId ?? null,
            action,
            JSON.stringify(prevEntry),
            JSON.stringify(updatedEntry),
            prevEntry.confidence,
            updatedEntry.confidence,
            reason,
            proposedBy,
          ],
        );

        return updatedEntry;
      });
    },

    get: async (id: string): Promise<KnowledgeEntry | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM knowledge_entries WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapKnowledgeEntry(res.rows[0]) : null;
    },

    listActive: async (): Promise<KnowledgeEntry[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM knowledge_entries WHERE active = true AND user_id = :user ORDER BY created_at ASC`,
      );
      return res.rows.map(mapKnowledgeEntry);
    },

    recordStats: async (
      id: string,
      statsDelta: KnowledgeStatsDelta,
    ): Promise<KnowledgeEntry | null> => {
      const hasLastUsedAt = statsDelta.lastUsedAt !== undefined;
      const lastUsedAtVal = hasLastUsedAt
        ? toIso(statsDelta.lastUsedAt)
        : null;

      const res = await this.query<DbRow>(
        `UPDATE knowledge_entries
         SET
           times_retrieved = times_retrieved + $2,
           times_used = times_used + $3,
           times_helped = times_helped + $4,
           times_failed = times_failed + $5,
           confidence = LEAST(1.0, GREATEST(0.0, confidence + $6)),
           last_used_at = CASE WHEN $7::boolean THEN $8::timestamptz ELSE last_used_at END,
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [
          id,
          statsDelta.retrievedDelta ?? 0,
          statsDelta.usedDelta ?? 0,
          statsDelta.helpedDelta ?? 0,
          statsDelta.failedDelta ?? 0,
          statsDelta.confidenceDelta ?? 0,
          hasLastUsedAt,
          lastUsedAtVal,
        ],
      );
      return res.rows[0] ? mapKnowledgeEntry(res.rows[0]) : null;
    },

    getHistory: async (entryId: string): Promise<KnowledgeHistoryRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM knowledge_history
         WHERE entry_id = $1 AND user_id = :user
         ORDER BY created_at ASC`,
        [entryId],
      );
      return res.rows.map(mapKnowledgeHistory);
    },

    rollback: async (
      historyId: string,
      reason?: string,
    ): Promise<KnowledgeEntry | null> => {
      return this.transaction(async (tx) => {
        const pgTx = tx as PgStore;
        const histRes = await pgTx.query<DbRow>(
          `SELECT * FROM knowledge_history WHERE id = $1 AND user_id = :user`,
          [historyId],
        );
        if (histRes.rows.length === 0) {
          return null;
        }
        const history = mapKnowledgeHistory(histRes.rows[0]);

        const entryRes = await pgTx.query<DbRow>(
          `SELECT * FROM knowledge_entries WHERE id = $1 AND user_id = :user FOR UPDATE`,
          [history.entryId],
        );
        if (entryRes.rows.length === 0) {
          return null;
        }
        const prevEntry = mapKnowledgeEntry(entryRes.rows[0]);
        const snap = history.previousSnapshot;

        let updatedRes: QueryResult<DbRow>;
        if (snap !== null) {
          const nextType =
            typeof snap.type === "string"
              ? (snap.type as KnowledgeType)
              : prevEntry.type;
          const nextText =
            typeof snap.text === "string" ? snap.text : prevEntry.text;
          const nextSite =
            snap.site === null || typeof snap.site === "string"
              ? snap.site
              : prevEntry.site;
          const nextPageTypes = Array.isArray(snap.pageTypes)
            ? (snap.pageTypes as PageType[])
            : prevEntry.pageTypes;
          const nextPhases = Array.isArray(snap.phases)
            ? (snap.phases as TaskPhase[])
            : prevEntry.phases;
          const nextRequired = Array.isArray(snap.requiredTags)
            ? (snap.requiredTags as SignatureTag[])
            : prevEntry.requiredTags;
          const nextBoost = Array.isArray(snap.boostTags)
            ? (snap.boostTags as SignatureTag[])
            : prevEntry.boostTags;
          const nextConfidence =
            typeof snap.confidence === "number"
              ? snap.confidence
              : prevEntry.confidence;
          const nextActive =
            typeof snap.active === "boolean" ? snap.active : prevEntry.active;

          updatedRes = await pgTx.query<DbRow>(
            `UPDATE knowledge_entries
             SET
               entry_type = $2,
               text = $3,
               site = $4,
               page_types_json = $5::jsonb,
               phases_json = $6::jsonb,
               required_tags_json = $7::jsonb,
               boost_tags_json = $8::jsonb,
               confidence = $9,
               active = $10,
               updated_at = now()
             WHERE id = $1 AND user_id = :user
             RETURNING *`,
            [
              prevEntry.id,
              nextType,
              nextText,
              nextSite,
              JSON.stringify(nextPageTypes),
              JSON.stringify(nextPhases),
              JSON.stringify(nextRequired),
              JSON.stringify(nextBoost),
              nextConfidence,
              nextActive,
            ],
          );
        } else {
          updatedRes = await pgTx.query<DbRow>(
            `UPDATE knowledge_entries
             SET active = false, updated_at = now()
             WHERE id = $1 AND user_id = :user
             RETURNING *`,
            [prevEntry.id],
          );
        }

        const rolledBackEntry = mapKnowledgeEntry(updatedRes.rows[0]);
        await pgTx.query(
          `INSERT INTO knowledge_history (
             user_id, entry_id, task_id, action, previous_text, new_text,
             previous_confidence, new_confidence, reason, proposed_by
           )
           VALUES (:user, $1, $2, 'rollback', $3, $4, $5, $6, $7, 'system')`,
          [
            prevEntry.id,
            history.taskId,
            JSON.stringify(prevEntry),
            JSON.stringify(rolledBackEntry),
            prevEntry.confidence,
            rolledBackEntry.confidence,
            reason ?? `rollback ${historyId}`,
          ],
        );

        return rolledBackEntry;
      });
    },
  };

  skills: Store["skills"] = {
    create: async (input: CreateSkillInput): Promise<SkillRecord> => {
      const pageTypesPayload =
        input.sourceTaskId !== undefined && input.sourceTaskId !== null
          ? JSON.stringify({ sourceTaskId: input.sourceTaskId })
          : "[]";

      const res = await this.query<DbRow>(
        `INSERT INTO skills (
           user_id, name, site, goal_pattern, page_types_json, parameters_json, steps_json, confidence
         )
         VALUES (:user, $1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)
         RETURNING *`,
        [
          input.name,
          input.site,
          input.goalPattern,
          pageTypesPayload,
          JSON.stringify(input.parameters),
          JSON.stringify(input.steps),
          input.confidence ?? 0.5,
        ],
      );
      return mapSkill(res.rows[0]);
    },

    get: async (id: string): Promise<SkillRecord | null> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM skills WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return res.rows[0] ? mapSkill(res.rows[0]) : null;
    },

    listActive: async (): Promise<SkillRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM skills WHERE active = true AND user_id = :user ORDER BY created_at ASC`,
      );
      return res.rows.map(mapSkill);
    },

    search: async (query: string, site?: string): Promise<SkillRecord[]> => {
      const trimmed = query.trim();
      if (trimmed.length === 0) {
        const res = await this.query<DbRow>(
          `SELECT * FROM skills
           WHERE active = true AND user_id = :user
             AND ($1::text IS NULL OR LOWER(site) = LOWER($1))
           ORDER BY confidence DESC, updated_at DESC`,
          [site ?? null],
        );
        return res.rows.map(mapSkill);
      }

      const res = await this.query<DbRow>(
        `SELECT *,
           ts_rank(search_tsv, plainto_tsquery('english', $1)) AS rank
         FROM skills
         WHERE active = true AND user_id = :user
           AND ($2::text IS NULL OR LOWER(site) = LOWER($2))
           AND (
             search_tsv @@ plainto_tsquery('english', $1)
             OR name ILIKE '%' || $1 || '%'
             OR goal_pattern ILIKE '%' || $1 || '%'
             OR COALESCE(site, '') ILIKE '%' || $1 || '%'
           )
         ORDER BY
           (search_tsv @@ plainto_tsquery('english', $1)) DESC,
           rank DESC,
           confidence DESC,
           updated_at DESC`,
        [trimmed, site ?? null],
      );
      return res.rows.map(mapSkill);
    },

    recordStats: async (
      id: string,
      statsDelta: SkillStatsDelta,
    ): Promise<SkillRecord | null> => {
      const hasLastUsedAt = statsDelta.lastUsedAt !== undefined;
      const lastUsedAtVal = hasLastUsedAt
        ? toIso(statsDelta.lastUsedAt)
        : null;

      const res = await this.query<DbRow>(
        `UPDATE skills
         SET
           times_retrieved = times_retrieved + $2,
           times_used = times_used + $3,
           times_helped = times_helped + $4,
           confidence = LEAST(1.0, GREATEST(0.0, confidence + $5)),
           last_used_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE last_used_at END,
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [
          id,
          statsDelta.retrievedDelta ?? 0,
          statsDelta.usedDelta ?? 0,
          statsDelta.helpedDelta ?? 0,
          statsDelta.confidenceDelta ?? 0,
          hasLastUsedAt,
          lastUsedAtVal,
        ],
      );
      return res.rows[0] ? mapSkill(res.rows[0]) : null;
    },
  };

  persona: Store["persona"] = {
    upsertFact: async (
      key: string,
      value: string,
      source: string,
    ): Promise<PersonaFact> => {
      const res = await this.query<DbRow>(
        `INSERT INTO persona_facts (user_id, fact_key, fact_value, source)
         VALUES (:user, $1, $2, $3)
         ON CONFLICT (user_id, fact_key) DO UPDATE SET
           fact_value = EXCLUDED.fact_value,
           source = EXCLUDED.source,
           updated_at = now()
         RETURNING *`,
        [key, value, source],
      );
      return mapPersonaFact(res.rows[0]);
    },

    listFacts: async (): Promise<PersonaFact[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM persona_facts WHERE user_id = :user ORDER BY fact_key ASC`,
      );
      return res.rows.map(mapPersonaFact);
    },

    deleteFact: async (key: string): Promise<boolean> => {
      const res = await this.query(
        `DELETE FROM persona_facts WHERE fact_key = $1 AND user_id = :user`,
        [key],
      );
      return (res.rowCount ?? 0) > 0;
    },

    createPreference: async (
      input: CreatePersonaPreferenceInput,
    ): Promise<PersonaPreference> => {
      const lastSeenAt = toIsoParam(input.lastSeenAt, new Date())!;
      const res = await this.query<DbRow>(
        `WITH new_id AS (SELECT gen_random_uuid() AS id)
         INSERT INTO persona_preferences (
           user_id, id, key, description, site, evidence_task_ids_json,
           confirmations, confidence, contradiction_history_json, last_seen_at
         )
         SELECT
           :user,
           new_id.id,
           $1 || ':' || new_id.id::text,
           $2,
           $3,
           $4::jsonb,
           $5,
           $6,
           $7::jsonb,
           $8::timestamptz
         FROM new_id
         RETURNING *`,
        [
          input.category,
          input.preference,
          input.site ?? null,
          JSON.stringify(input.evidenceTaskIds ?? []),
          input.observationCount ?? 1,
          input.confidence ?? 0.3,
          JSON.stringify({ category: input.category }),
          lastSeenAt,
        ],
      );
      return mapPersonaPreference(res.rows[0]);
    },

    updatePreference: async (
      id: string,
      patch: UpdatePersonaPreferencePatch,
    ): Promise<PersonaPreference | null> => {
      const hasPref = patch.preference !== undefined;
      const hasEvidence = patch.evidenceTaskIds !== undefined;
      const hasConfidence = patch.confidence !== undefined;
      const hasObsCount = patch.observationCount !== undefined;
      const hasLastSeen = patch.lastSeenAt !== undefined;
      const hasActive = patch.active !== undefined;

      const res = await this.query<DbRow>(
        `UPDATE persona_preferences
         SET
           description = CASE WHEN $2::boolean THEN $3 ELSE description END,
           evidence_task_ids_json = CASE WHEN $4::boolean THEN $5::jsonb ELSE evidence_task_ids_json END,
           confidence = CASE WHEN $6::boolean THEN $7 ELSE confidence END,
           confirmations = CASE WHEN $8::boolean THEN $9 ELSE confirmations END,
           last_seen_at = CASE WHEN $10::boolean THEN $11::timestamptz ELSE last_seen_at END,
           active = CASE WHEN $12::boolean THEN $13 ELSE active END,
           updated_at = now()
         WHERE id = $1 AND user_id = :user
         RETURNING *`,
        [
          id,
          hasPref,
          patch.preference ?? null,
          hasEvidence,
          JSON.stringify(patch.evidenceTaskIds ?? []),
          hasConfidence,
          patch.confidence ?? 0,
          hasObsCount,
          patch.observationCount ?? 0,
          hasLastSeen,
          hasLastSeen ? toIso(patch.lastSeenAt) : null,
          hasActive,
          patch.active ?? true,
        ],
      );
      return res.rows[0] ? mapPersonaPreference(res.rows[0]) : null;
    },

    listPreferences: async (): Promise<PersonaPreference[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM persona_preferences WHERE user_id = :user ORDER BY created_at ASC`,
      );
      return res.rows.map(mapPersonaPreference);
    },

    deletePreference: async (id: string): Promise<boolean> => {
      const res = await this.query(
        `DELETE FROM persona_preferences WHERE id = $1 AND user_id = :user`,
        [id],
      );
      return (res.rowCount ?? 0) > 0;
    },
  };

  retrievalLogs: Store["retrievalLogs"] = {
    append: async (
      input: AppendRetrievalLogInput,
    ): Promise<RetrievalLogRecord> => {
      const sigWithMode = JSON.stringify({
        ...input.signature,
        __mode: input.mode,
      });

      const res = await this.query<DbRow>(
        `INSERT INTO retrieval_logs (
           user_id, task_id, turn, query_text, signature_json, top_candidates_json, packed_ids, tokens_used
         )
         VALUES (:user, $1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)
         RETURNING *`,
        [
          input.taskId,
          input.turn,
          input.query ?? null,
          sigWithMode,
          JSON.stringify(input.topCandidates),
          JSON.stringify(input.packedItemIds),
          input.totalTokens,
        ],
      );
      return mapRetrievalLog(res.rows[0]);
    },

    listByTask: async (taskId: string): Promise<RetrievalLogRecord[]> => {
      const res = await this.query<DbRow>(
        `SELECT * FROM retrieval_logs
         WHERE task_id = $1 AND user_id = :user
         ORDER BY turn ASC, created_at ASC`,
        [taskId],
      );
      return res.rows.map(mapRetrievalLog);
    },
  };

  authSecrets: Store["authSecrets"] = {
    get: async (): Promise<AuthSecretRecord | null> => {
      const res = await this.query<DbRow>(`SELECT * FROM users WHERE id = :user`);
      return res.rows[0] ? mapAuthSecrets(res.rows[0]) : null;
    },

    upsertPasscode: async (hash: string): Promise<AuthSecretRecord> => {
      const res = await this.query<DbRow>(
        `UPDATE users SET approval_passcode_hash = $1, updated_at = now()
         WHERE id = :user
         RETURNING *`,
        [hash],
      );
      return mapAuthSecrets(userRow(res));
    },

    upsertTotp: async (encryptedSecret: string): Promise<AuthSecretRecord> => {
      const res = await this.query<DbRow>(
        `UPDATE users SET totp_secret_enc = $1, updated_at = now()
         WHERE id = :user
         RETURNING *`,
        [encryptedSecret],
      );
      return mapAuthSecrets(userRow(res));
    },

    setFallbackCode: async (
      hash: string,
      expiresAt: string | Date,
    ): Promise<AuthSecretRecord> => {
      const res = await this.query<DbRow>(
        `UPDATE users
         SET email_fallback_hash = $1, email_fallback_expires_at = $2::timestamptz, updated_at = now()
         WHERE id = :user
         RETURNING *`,
        [hash, toIso(expiresAt)],
      );
      return mapAuthSecrets(userRow(res));
    },

    clearFallbackCode: async (): Promise<void> => {
      await this.query(
        `UPDATE users
         SET email_fallback_hash = NULL, email_fallback_expires_at = NULL, updated_at = now()
         WHERE id = :user`,
      );
    },
  };

  telemetry: Store["telemetry"] = createPgTelemetry((text, values) => this.query(text, values), {
    approval: mapApproval,
    handoff: mapHandoff,
  });
  modelSettings: Store["modelSettings"] = pgModelSettings((text, values) => this.query(text, values));

  settings: Store["settings"] = {
    get: async (): Promise<AppSettings> => {
      const res = await this.query<DbRow>(`SELECT * FROM settings WHERE id = 1`);
      if (res.rows.length === 0) {
        throw new Error(
          "Settings row (id=1) not found; ensure database migrations have been applied.",
        );
      }
      return mapSettings(res.rows[0]);
    },

    update: async (patch: UpdateSettingsPatch): Promise<AppSettings> => {
      const current = await this.settings.get();
      const nextWeights = {
        ...current.retrievalWeights,
        ...(patch.retrievalWeights ?? {}),
      };
      const nextMemoryEnabled =
        patch.memoryEnabled !== undefined
          ? patch.memoryEnabled
          : current.memoryEnabled;
      const weightsPayload = JSON.stringify({
        ...nextWeights,
        __memoryEnabled: nextMemoryEnabled,
      });

      const res = await this.query<DbRow>(
        `UPDATE settings
         SET
           max_turns = $1,
           max_consecutive_failed_turns = $2,
           full_turns_in_context = $3,
           max_prompt_tokens = $4,
           retrieval_token_budget = $5,
           conversation_idle_hours = $6,
           phone_callback_threshold_sec = $7,
           approval_timeout_ms = $8,
           handoff_timeout_ms = $9,
           approval_max_attempts = $10,
           retrieval_weights_json = $11::jsonb,
           updated_at = now()
         WHERE id = 1
         RETURNING *`,
        [
          patch.maxTurns ?? current.maxTurns,
          patch.maxConsecutiveFailedTurns ?? current.maxConsecutiveFailedTurns,
          patch.fullTurnsKept ?? current.fullTurnsKept,
          patch.contextTokenBudget ?? current.contextTokenBudget,
          patch.retrievalTokenBudget ?? current.retrievalTokenBudget,
          patch.conversationIdleHours ?? current.conversationIdleHours,
          patch.phoneCallbackThresholdSeconds ??
            current.phoneCallbackThresholdSeconds,
          (patch.approvalTimeoutSeconds ?? current.approvalTimeoutSeconds) *
            1000,
          (patch.handoffTimeoutSeconds ?? current.handoffTimeoutSeconds) * 1000,
          patch.approvalMaxAttempts ?? current.approvalMaxAttempts,
          weightsPayload,
        ],
      );
      return mapSettings(res.rows[0]);
    },
  };
}
