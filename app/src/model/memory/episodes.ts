import type { Store } from "../store/Store";
import type {
  CallRecord,
  EpisodeRecord,
  MessageRecord,
  TaskRecord,
  ToolCallRecord,
} from "../types";
import type { EpisodeWriter } from "./Memory";
import type { MemoryJsonCompleter } from "./safetyFilter";

/** Options for constructing `DefaultEpisodeWriter`. */
export interface DefaultEpisodeWriterOptions {
  store: Store;
  completer?: MemoryJsonCompleter;
  model?: string;
  /** Optional hook to load phone calls for a conversation if the store lacks `calls.listByConversation`. */
  callTranscriptProvider?: (conversationId: string) => Promise<CallRecord[]>;
}

/** Optional per-call inputs for `writeConversationEpisode`. */
export interface WriteConversationEpisodeOptions {
  calls?: CallRecord[];
  callIds?: string[];
}

interface TaskEpisodeSummaryPayload {
  summary: string;
  whatWorked: string[];
  whatFailed: string[];
}

interface ConversationEpisodeSummaryPayload {
  summary: string;
  whatWorked: string[];
}

type StoreWithOptionalHelpers = Store & {
  tasks: Store["tasks"] & {
    listByConversation?: (conversationId: string) => Promise<TaskRecord[]>;
  };
  calls: Store["calls"] & {
    listByConversation?: (conversationId: string) => Promise<CallRecord[]>;
  };
  snapshotState?: () => {
    tasks?: TaskRecord[];
    calls?: CallRecord[];
  };
};

const TASK_EPISODE_SYSTEM = [
  "You summarize completed browser automation tasks into concise episodic memory.",
  "Return JSON with: summary (1-3 sentences), whatWorked (short bullet strings), whatFailed (short bullet strings).",
  "Be factual and concise. Do not invent outcomes or include passwords, card numbers, passcodes, or one-time codes.",
].join("\n");

const CONVERSATION_EPISODE_SYSTEM = [
  "You summarize a closed owner-agent conversation (including any messages, phone call transcripts, and linked tasks) into concise searchable episodic memory.",
  "Works both when the conversation had tasks and when it was purely chat or a phone call with zero tasks.",
  "Return JSON with: summary (1-3 sentences preserving key topics, requests, decisions, and call transcript details) and whatWorked (short bullet strings).",
  "Do not include passwords, card numbers, passcodes, or one-time codes.",
].join("\n");

const TASK_EPISODE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    whatWorked: { type: "array", items: { type: "string" } },
    whatFailed: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "whatWorked", "whatFailed"],
  additionalProperties: false,
};

const CONVERSATION_EPISODE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    whatWorked: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "whatWorked"],
  additionalProperties: false,
};

function extractHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("about:") || trimmed.startsWith("data:")) {
    return null;
  }
  try {
    const host = new URL(trimmed).hostname.toLowerCase().replace(/^www\./, "");
    return host || null;
  } catch {
    return null;
  }
}

function addSiteFromUrl(sites: Set<string>, value: unknown): void {
  if (typeof value !== "string") {
    return;
  }
  const host = extractHost(value);
  if (host) {
    sites.add(host);
  }
}

function extractSitesFromSnapshotObj(sites: Set<string>, obj: unknown): void {
  if (!obj || typeof obj !== "object") {
    return;
  }
  const rec = obj as Record<string, unknown>;
  addSiteFromUrl(sites, rec.url);
}

/** Extracts unique visited hostnames from task tool calls and snapshot URLs. */
export function extractVisitedSites(toolCalls: readonly ToolCallRecord[]): string[] {
  const sites = new Set<string>();
  for (const tc of toolCalls) {
    addSiteFromUrl(sites, tc.args?.url);
    if (Array.isArray(tc.args?.steps)) {
      for (const step of tc.args.steps) {
        if (step && typeof step === "object") {
          addSiteFromUrl(sites, (step as Record<string, unknown>).url);
        }
      }
    }
    if (tc.resultJson) {
      addSiteFromUrl(sites, tc.resultJson.url);
      extractSitesFromSnapshotObj(sites, tc.resultJson.snapshot);
      extractSitesFromSnapshotObj(sites, tc.resultJson.beforeSnapshot);
      extractSitesFromSnapshotObj(sites, tc.resultJson.afterSnapshot);
    }
    const urlMatches = tc.resultText.match(/https?:\/\/[^\s"'<>]+/g);
    if (urlMatches) {
      for (const match of urlMatches) {
        addSiteFromUrl(sites, match);
      }
    }
  }
  return Array.from(sites);
}

function sanitizeStringList(items: unknown, fallback: string[]): string[] {
  if (!Array.isArray(items)) {
    return fallback;
  }
  return items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 8);
}

function buildFallbackTaskSummary(
  task: TaskRecord,
  sites: readonly string[],
  toolCalls: readonly ToolCallRecord[]
): TaskEpisodeSummaryPayload {
  const siteSuffix = sites.length > 0 ? ` on ${sites.join(", ")}` : "";
  const summary =
    task.summary?.trim() ||
    `Task "${task.goal}" finished with status ${task.status} in ${task.turnCount} turn(s)${siteSuffix}.`;

  const whatWorked: string[] = [];
  for (const item of task.checkpoint.checked.slice(0, 5)) {
    whatWorked.push(`${item.item}: ${item.result}`.slice(0, 160));
  }
  if (whatWorked.length === 0 && task.status === "done") {
    for (const tc of toolCalls) {
      if (!tc.isError && tc.toolName !== "reason" && tc.toolName !== "note") {
        whatWorked.push(`${tc.toolName} succeeded`.slice(0, 160));
        if (whatWorked.length >= 3) {
          break;
        }
      }
    }
  }

  const whatFailed: string[] = [];
  for (const tc of toolCalls) {
    if (tc.isError) {
      whatFailed.push(`${tc.toolName}: ${tc.resultText.slice(0, 120)}`);
      if (whatFailed.length >= 5) {
        break;
      }
    }
  }

  return { summary, whatWorked, whatFailed };
}

function buildFallbackConversationSummary(
  channel: string,
  messages: readonly MessageRecord[],
  calls: readonly CallRecord[],
  tasks: readonly TaskRecord[],
  taskEpisodes: readonly EpisodeRecord[]
): ConversationEpisodeSummaryPayload {
  const parts: string[] = [];
  const ownerMsgs = messages
    .filter((m) => m.role === "owner")
    .map((m) => m.content.trim())
    .filter((c) => c.length > 0);
  if (ownerMsgs.length > 0) {
    parts.push(`Owner discussed: ${ownerMsgs.slice(0, 5).join(" | ")}`);
  }

  const transcripts = calls
    .map((c) => c.transcript?.trim() ?? "")
    .filter((t) => t.length > 0);
  if (transcripts.length > 0) {
    parts.push(`Phone transcript: ${transcripts.join(" | ").slice(0, 600)}`);
  }

  if (tasks.length > 0 || taskEpisodes.length > 0) {
    const taskDescriptions =
      taskEpisodes.length > 0
        ? taskEpisodes.map((ep) => `${ep.goal ?? "task"} (${ep.status ?? "unknown"})`)
        : tasks.map((t) => `${t.goal} (${t.status})`);
    parts.push(`Tasks: ${taskDescriptions.join("; ")}`);
  }

  const summary =
    parts.length > 0
      ? `${channel} conversation: ${parts.join(". ").slice(0, 1200)}`
      : `${channel} conversation with ${messages.length} message(s).`;

  const whatWorked: string[] = [];
  if (taskEpisodes.length > 0) {
    for (const ep of taskEpisodes) {
      for (const w of ep.whatWorked.slice(0, 2)) {
        whatWorked.push(w);
      }
    }
  } else if (messages.length > 0 || transcripts.length > 0) {
    whatWorked.push("Conversation recorded without task execution");
  }

  return { summary, whatWorked: whatWorked.slice(0, 8) };
}

function formatTaskPrompt(
  task: TaskRecord,
  sites: readonly string[],
  messages: readonly MessageRecord[],
  toolCalls: readonly ToolCallRecord[]
): string {
  const msgLines = messages
    .slice(-20)
    .map((m) => `[${m.role}] ${m.content.slice(0, 250)}`);
  const checkedLines = task.checkpoint.checked
    .slice(-15)
    .map((c) => `- ${c.item}: ${c.result}`);
  const toolLines = toolCalls.slice(-25).map((tc) => {
    const status = tc.isError ? "ERROR" : "OK";
    return `T${tc.turn} ${tc.toolName} (${status}): ${tc.resultText.slice(0, 220)}`;
  });

  return [
    `Goal: ${task.goal}`,
    `Channel: ${task.channel}`,
    `Status: ${task.status}`,
    `Turns: ${task.turnCount}`,
    `Sites: ${sites.join(", ") || "none"}`,
    `Task summary: ${task.summary ?? "(none)"}`,
    checkedLines.length > 0 ? `Checked:\n${checkedLines.join("\n")}` : "",
    msgLines.length > 0 ? `Messages:\n${msgLines.join("\n")}` : "",
    toolLines.length > 0 ? `Tool calls:\n${toolLines.join("\n")}` : "",
  ]
    .filter((block) => block.length > 0)
    .join("\n\n");
}

function formatConversationPrompt(
  channel: string,
  messages: readonly MessageRecord[],
  calls: readonly CallRecord[],
  tasks: readonly TaskRecord[],
  taskEpisodes: readonly EpisodeRecord[]
): string {
  const msgLines = messages
    .slice(-30)
    .map((m) => `[${m.role}] ${m.content.slice(0, 300)}`);
  const callLines = calls
    .filter((c) => (c.transcript ?? "").trim().length > 0)
    .map(
      (c) =>
        `Call ${c.vapiCallId} (${c.direction}, ${c.endedReason ?? c.status}): ${(c.transcript ?? "").slice(0, 800)}`
    );
  const taskLines =
    taskEpisodes.length > 0
      ? taskEpisodes.map(
          (ep) =>
            `- Task "${ep.goal ?? ""}" (${ep.status ?? "unknown"}): ${ep.summary}`
        )
      : tasks.map((t) => `- Task "${t.goal}" (${t.status}): ${t.summary ?? ""}`);

  return [
    `Channel: ${channel}`,
    msgLines.length > 0 ? `Messages:\n${msgLines.join("\n")}` : "Messages: (none)",
    callLines.length > 0 ? `Phone calls:\n${callLines.join("\n")}` : "",
    taskLines.length > 0 ? `Tasks:\n${taskLines.join("\n")}` : "Tasks: (none)",
  ]
    .filter((block) => block.length > 0)
    .join("\n\n");
}

/**
 * Persists task and conversation episodic summaries and owner feedback.
 */
export class DefaultEpisodeWriter implements EpisodeWriter {
  private readonly store: StoreWithOptionalHelpers;
  private readonly completer?: MemoryJsonCompleter;
  private readonly model?: string;
  private readonly callTranscriptProvider?: (
    conversationId: string
  ) => Promise<CallRecord[]>;

  constructor(options: DefaultEpisodeWriterOptions) {
    this.store = options.store as StoreWithOptionalHelpers;
    this.completer = options.completer;
    this.model = options.model;
    this.callTranscriptProvider = options.callTranscriptProvider;
  }

  async writeTaskEpisode(taskId: string): Promise<EpisodeRecord> {
    const task = await this.store.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const existing = await this.findExistingTaskEpisode(taskId, task.goal);
    if (existing) {
      return existing;
    }

    const [messages, toolCalls] = await Promise.all([
      this.store.messages.listByTask(taskId),
      this.store.toolCalls.listByTask(taskId),
    ]);

    const sites = extractVisitedSites(toolCalls);
    const durationMs = this.computeTaskDurationMs(task, toolCalls);
    const fallback = buildFallbackTaskSummary(task, sites, toolCalls);

    let generated = fallback;
    if (this.completer) {
      try {
        const res = await this.completer.completeJson<TaskEpisodeSummaryPayload>({
          purpose: "episode.task",
          model: this.model,
          system: TASK_EPISODE_SYSTEM,
          prompt: formatTaskPrompt(task, sites, messages, toolCalls),
          schemaName: "task_episode_summary",
          schema: TASK_EPISODE_SCHEMA,
          effort: "low",
          maxTokens: 512,
        });
        const summary =
          typeof res.data?.summary === "string" && res.data.summary.trim().length > 0
            ? res.data.summary.trim()
            : fallback.summary;
        generated = {
          summary,
          whatWorked: sanitizeStringList(res.data?.whatWorked, fallback.whatWorked),
          whatFailed: sanitizeStringList(res.data?.whatFailed, fallback.whatFailed),
        };
      } catch {
        generated = fallback;
      }
    }

    return this.store.episodes.create({
      kind: "task",
      conversationId: task.conversationId,
      taskId: task.id,
      channel: task.channel,
      goal: task.goal,
      sites,
      status: task.status,
      turns: task.turnCount,
      durationMs,
      whatWorked: generated.whatWorked,
      whatFailed: generated.whatFailed,
      summary: generated.summary,
      messageIds: messages.map((m) => m.id),
    });
  }

  async writeConversationEpisode(
    conversationId: string,
    options?: WriteConversationEpisodeOptions
  ): Promise<EpisodeRecord> {
    const conv = await this.store.conversations.get(conversationId);
    if (!conv) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    const existing = await this.findExistingConversationEpisode(conversationId);
    if (existing) {
      return existing;
    }

    const messages = await this.store.messages.listByConversation(conversationId);
    const [tasks, taskEpisodes, calls] = await Promise.all([
      this.collectConversationTasks(conversationId, messages),
      this.collectConversationTaskEpisodes(conversationId),
      this.collectConversationCalls(conversationId, options),
    ]);

    const linkedTaskEpisodeIds = taskEpisodes.map((ep) => ep.id);
    const messageIds = messages.map((m) => m.id);
    const sitesSet = new Set<string>();
    for (const ep of taskEpisodes) {
      for (const site of ep.sites) {
        sitesSet.add(site);
      }
    }

    const goalList =
      tasks.length > 0
        ? tasks.map((t) => t.goal)
        : taskEpisodes
            .map((ep) => ep.goal)
            .filter((g): g is string => typeof g === "string" && g.length > 0);
    const combinedGoal = goalList.length > 0 ? goalList.join("; ") : null;

    const totalTurns = tasks.reduce((sum, t) => sum + t.turnCount, 0);
    const durationMs = conv.endedAt
      ? Math.max(0, Date.parse(conv.endedAt) - Date.parse(conv.startedAt))
      : null;

    const fallback = buildFallbackConversationSummary(
      conv.channel,
      messages,
      calls,
      tasks,
      taskEpisodes
    );

    let generated = fallback;
    if (this.completer) {
      try {
        const res =
          await this.completer.completeJson<ConversationEpisodeSummaryPayload>({
            purpose: "episode.conversation",
            model: this.model,
            system: CONVERSATION_EPISODE_SYSTEM,
            prompt: formatConversationPrompt(
              conv.channel,
              messages,
              calls,
              tasks,
              taskEpisodes
            ),
            schemaName: "conversation_episode_summary",
            schema: CONVERSATION_EPISODE_SCHEMA,
            effort: "low",
            maxTokens: 512,
          });
        const summary =
          typeof res.data?.summary === "string" && res.data.summary.trim().length > 0
            ? res.data.summary.trim()
            : fallback.summary;
        generated = {
          summary,
          whatWorked: sanitizeStringList(res.data?.whatWorked, fallback.whatWorked),
        };
      } catch {
        generated = fallback;
      }
    }

    return this.store.episodes.create({
      kind: "conversation",
      conversationId: conv.id,
      taskId: null,
      channel: conv.channel,
      goal: combinedGoal,
      sites: Array.from(sitesSet),
      status: conv.endedAt ? "closed" : "open",
      turns: tasks.length > 0 ? totalTurns : null,
      durationMs,
      whatWorked: generated.whatWorked,
      whatFailed: [],
      summary: generated.summary,
      linkedTaskEpisodeIds,
      messageIds,
    });
  }

  async recordOwnerFeedback(
    episodeId: string,
    feedback: string
  ): Promise<EpisodeRecord | null> {
    return this.store.episodes.setOwnerFeedback(episodeId, feedback);
  }

  private computeTaskDurationMs(
    task: TaskRecord,
    toolCalls: readonly ToolCallRecord[]
  ): number {
    if (task.finishedAt) {
      const startIso = task.startedAt ?? task.createdAt;
      const diff = Date.parse(task.finishedAt) - Date.parse(startIso);
      if (Number.isFinite(diff) && diff >= 0) {
        return diff;
      }
    }
    return toolCalls.reduce((sum, tc) => sum + tc.durationMs, 0);
  }

  private async findExistingTaskEpisode(
    taskId: string,
    goal: string
  ): Promise<EpisodeRecord | null> {
    const recent = await this.store.episodes.listRecent(100);
    const match = recent.find(
      (ep) => ep.kind === "task" && ep.taskId === taskId
    );
    if (match) {
      return match;
    }
    if (goal.trim().length > 0) {
      const searched = await this.store.episodes.search(goal, "task", 20);
      return searched.find((ep) => ep.taskId === taskId) ?? null;
    }
    return null;
  }

  private async findExistingConversationEpisode(
    conversationId: string
  ): Promise<EpisodeRecord | null> {
    const recent = await this.store.episodes.listRecent(100);
    return (
      recent.find(
        (ep) =>
          ep.kind === "conversation" && ep.conversationId === conversationId
      ) ?? null
    );
  }

  private async collectConversationTaskEpisodes(
    conversationId: string
  ): Promise<EpisodeRecord[]> {
    const recent = await this.store.episodes.listRecent(200);
    return recent.filter(
      (ep) => ep.kind === "task" && ep.conversationId === conversationId
    );
  }

  private async collectConversationTasks(
    conversationId: string,
    messages: readonly MessageRecord[]
  ): Promise<TaskRecord[]> {
    const byId = new Map<string, TaskRecord>();

    if (typeof this.store.tasks.listByConversation === "function") {
      const rows = await this.store.tasks.listByConversation(conversationId);
      for (const task of rows) {
        byId.set(task.id, task);
      }
    }

    if (typeof this.store.snapshotState === "function") {
      const snap = this.store.snapshotState();
      for (const task of snap.tasks ?? []) {
        if (task.conversationId === conversationId) {
          byId.set(task.id, task);
        }
      }
    }

    const msgTaskIds = new Set<string>();
    for (const msg of messages) {
      if (msg.taskId && !byId.has(msg.taskId)) {
        msgTaskIds.add(msg.taskId);
      }
    }
    for (const taskId of msgTaskIds) {
      const task = await this.store.tasks.get(taskId);
      if (task && task.conversationId === conversationId) {
        byId.set(task.id, task);
      }
    }

    return Array.from(byId.values()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt)
    );
  }

  private async collectConversationCalls(
    conversationId: string,
    options?: WriteConversationEpisodeOptions
  ): Promise<CallRecord[]> {
    const byVapiId = new Map<string, CallRecord>();
    const addCall = (call: CallRecord | null | undefined) => {
      if (!call) {
        return;
      }
      if (
        call.conversationId === conversationId ||
        call.conversationId === null
      ) {
        byVapiId.set(call.vapiCallId, call);
      }
    };

    if (options?.calls) {
      for (const call of options.calls) {
        addCall(call);
      }
    }

    if (options?.callIds) {
      for (const vapiCallId of options.callIds) {
        addCall(await this.store.calls.getByVapiCallId(vapiCallId));
      }
    }

    if (typeof this.store.calls.listByConversation === "function") {
      const rows = await this.store.calls.listByConversation(conversationId);
      for (const call of rows) {
        byVapiId.set(call.vapiCallId, call);
      }
    }

    if (this.callTranscriptProvider) {
      const rows = await this.callTranscriptProvider(conversationId);
      for (const call of rows) {
        byVapiId.set(call.vapiCallId, call);
      }
    }

    if (typeof this.store.snapshotState === "function") {
      const snap = this.store.snapshotState();
      for (const call of snap.calls ?? []) {
        if (call.conversationId === conversationId) {
          byVapiId.set(call.vapiCallId, call);
        }
      }
    }

    return Array.from(byVapiId.values()).sort((a, b) =>
      a.startedAt.localeCompare(b.startedAt)
    );
  }
}
