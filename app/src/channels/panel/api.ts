/**
 * The panel API's response shapes: GET /state, GET /api/dashboard. Types only, so the console
 * (app/web) imports them without the server.
 */
import type {
  ApprovalLevel,
  Channel,
  Step,
  TaskMode,
  TerminalTaskStatus,
} from "../../model/types";

/** Queued task entry displayed in the panel sidebar/header. */
export interface PanelQueuedTask {
  taskId: string;
  goal: string;
  channel: Channel;
  at: number;
}

/** Structured task notes accumulated from `note-added` events. */
export interface PanelNotes {
  criteria: string[];
  checked: string[];
  next: string | null;
}

/** Most recent memory retrieval summary for the active task. */
export interface PanelRetrievalSummary {
  turn: number;
  packedCount: number;
  totalTokens: number;
  cacheHit: boolean;
  site: string;
  pageType: string;
  phase: string;
}

/** Summarized live state rendered by the stage web panel. */
export interface PanelState {
  current: {
    taskId: string;
    goal: string;
    mode: TaskMode;
    channel: Channel;
    steps: {
      text: string;
      ok: boolean;
      status: "ok" | "failed" | "outcome_unknown";
      ms: number;
    }[];
    aiCalls: number;
    turns: number;
    notes: PanelNotes;
    retrieval: PanelRetrievalSummary | null;
    waitingFor: string | null;
    waitingQuestion: string | null;
    handoff: { reason: string; url: string; portalUrl: string } | null;
    startedAt: number;
    finished: null | {
      status: TerminalTaskStatus;
      summary: string;
      ms: number;
      turns: number;
    };
  } | null;
  queued: PanelQueuedTask[];
  lastAiRun: { ms: number; aiCalls: number; turns: number } | null;
  lastReplay: { ms: number; aiCalls: number; turns: number } | null;
}

/** Detailed telemetry for the current (or most recently finished) task. */
export interface ActiveRunAnalytics {
  taskId: string;
  model: string | null;
  tokens: { input: number; output: number; cacheRead: number };
  aiLatencyMs: number;
  stepLatencyMs: number;
  stepCounts: { total: number; ok: number; failed: number; unknown: number };
  steps: {
    index: number;
    turn: number;
    action: Step["action"];
    text: string;
    ok: boolean;
    status: "ok" | "failed" | "outcome_unknown";
    ms: number;
    error?: string;
    at: number;
  }[];
  aiCalls: {
    turn: number;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    ms: number;
    at: number;
  }[];
  retrievals: {
    turn: number;
    site: string;
    url: string;
    pageType: string;
    phase: string;
    tags: string[];
    packedCount: number;
    totalTokens: number;
    cacheHit: boolean;
    at: number;
  }[];
  approval: {
    approvalId: string;
    level: ApprovalLevel;
    summary: string;
    approvalUrl?: string;
  } | null;
}

/** Summary row for a finished task shown in the Runs history tab. */
export interface CompletedRunRecord {
  taskId: string;
  goal: string;
  mode: TaskMode;
  channel: Channel;
  status: TerminalTaskStatus;
  summary: string;
  turns: number;
  aiCalls: number;
  stepCount: number;
  failedSteps: number;
  tokensTotal: number;
  ms: number;
  finishedAt: number;
}

/** Unified event item rendered in the chronological Timeline tab. */
export interface TimelineItem {
  id: string;
  kind:
    | "task"
    | "memory"
    | "ai"
    | "step"
    | "note"
    | "gate"
    | "portal"
    | "ask"
    | "done";
  title: string;
  detail: string;
  status: "info" | "ok" | "warn" | "fail";
  ms?: number;
  at: number;
}

/** Full monitoring dashboard payload returned by `GET /api/dashboard`. */
export interface PanelDashboard {
  state: PanelState;
  active: ActiveRunAnalytics | null;
  history: CompletedRunRecord[];
  timeline: TimelineItem[];
}
