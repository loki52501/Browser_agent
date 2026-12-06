import type {
  ApprovalDecision,
  ApprovalLevel,
  Channel,
  GateDecisionRecord,
  GateFacts,
  HandoffOutcome,
  PageSignature,
  Snapshot,
  Step,
  TaskEvent,
  TaskStatus,
} from "../model/types";

/** Owner message submitted from any channel into the runner. */
export interface RunnerMessageInput {
  channel: Channel;
  externalId?: string;
  text: string;
  callId?: string;
  receivedAt?: string;
  /**
   * A separate request (e.g. another person on a phone call), never a change to the running task
   * or an answer to its question: it becomes its own task, queued first-in-first-out, so answers
   * come back in the order the requests were made.
   */
  newRequest?: boolean;
  /**
   * Who asked, when several people share a phone call. Kept apart from `text` so commands
   * ("stop", "again", "new conversation") are still recognised; the task sees
   * "[Asked by NAME on the call] ...".
   */
  askedBy?: string;
}

/** Outcome of submitting a channel message to the runner. */
export type SubmitMessageResult =
  | { action: "started_task"; taskId: string; conversationId: string }
  | { action: "queued_task"; taskId: string; conversationId: string }
  | { action: "injected_to_active"; taskId: string; conversationId: string }
  | { action: "answered_question"; taskId: string; conversationId: string }
  | { action: "cancelled"; taskId: string; conversationId: string }
  | { action: "replayed_skill"; taskId: string; conversationId: string }
  | { action: "rejected_secret"; reason: string; conversationId: string }
  | { action: "replied"; reply: string; conversationId: string };

/** Result of starting a new AI task. */
export type StartTaskResult =
  | { ok: true; taskId: string; status: "running" | "queued" }
  | { ok: false; reason: string };

/** Result of replaying the most recent skill. */
export type ReplaySkillResult =
  | { ok: true; taskId: string }
  | { ok: false; reason: "busy" | "none" | "error"; message?: string };

/** Snapshot of current runner state exposed to channels and the panel. */
export interface RunnerStatus {
  activeTaskId: string | null;
  status: TaskStatus | "idle";
  goal: string | null;
  channel: Channel | null;
  queuedCount: number;
  pendingApprovalId: string | null;
  pendingHandoffId: string | null;
  pendingQuestion: string | null;
}

/** Captures a live PNG viewport frame and metadata from the active browser engine. */
export interface LiveBrowserFrame {
  png: Buffer;
  url: string;
  viewport: { width: number; height: number };
  capturedAt: number;
}

/** Task execution orchestrator coordinating the tool loop, persistence, and recovery. */
export interface Runner {
  submitMessage(msg: RunnerMessageInput): Promise<SubmitMessageResult>;
  startTask(goal: string, channel: Channel): Promise<StartTaskResult>;
  replayLastSkill(channel: Channel): Promise<ReplaySkillResult>;
  cancelActive(): Promise<boolean>;
  answerQuestion(taskId: string, answer: string): Promise<boolean>;
  resolveOneTapApproval(
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<boolean>;
  resolveHandoff(handoffId: string, outcome: HandoffOutcome): Promise<boolean>;
  status(): Promise<RunnerStatus>;
  resumePending(): Promise<void>;
  onEvent(cb: (event: TaskEvent) => void): () => void;
  setCallControlUrl?(callId: string, url: string): Promise<void>;
  captureLiveView?(): Promise<LiveBrowserFrame | null>;
}

/** Deterministic gate classification for a candidate browser step. */
export interface StepClassification {
  needsApproval: boolean;
  level: ApprovalLevel | null;
  reason: string;
  refused?: boolean;
  record?: GateDecisionRecord;
}

/** Result of validating whether navigation to a URL is permitted. */
export interface OriginCheckResult {
  allowed: boolean;
  origin: string | null;
  reason?: string;
}

/** Deterministic safety gate that inspects every step and navigation before execution. */
export interface Gate {
  classifyStep(
    step: Step,
    signature: PageSignature,
    url: string,
    facts?: GateFacts
  ): StepClassification;
  checkOrigin(
    url: string,
    allowRealWeb: boolean,
    allowedOrigin?: string
  ): OriginCheckResult;
  buildApprovalSummary(step: Step, snapshot: Snapshot, facts?: GateFacts): string;
}
