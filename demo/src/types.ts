export type Step =
  | { action: "click"; role: string; name: string; nth?: number }
  | { action: "fill"; role: string; name: string; value: string; nth?: number }
  | { action: "select"; role: string; name: string; value: string; nth?: number }
  | { action: "navigate"; url: string }
  | { action: "press"; key: string }
  | { action: "scroll"; direction: "down" | "up" }
  | { action: "back" }
  | { action: "wait"; ms: number };

export interface PageElement {
  ref: string;
  role: string;
  name: string;
}

export interface Snapshot {
  url: string;
  title: string;
  elements: PageElement[];
  pageText?: string;
  screenshotBase64?: string;
}

export interface StepOutcome {
  step: Step;
  ok: boolean;
  error?: string;
  ms: number;
}

export type Channel = "terminal" | "telegram" | "phone";
export type TaskMode = "ai" | "replay";
export type Decision = "approve" | "cancel" | "timeout";
export type HandoffOutcome = "resumed" | "cancelled" | "timeout";
export type TaskStatus = "done" | "cancelled" | "failed";

export type TaskEvent =
  | { type: "task-started"; taskId: string; goal: string; channel: Channel; mode: TaskMode; at: number }
  | { type: "ai-call"; taskId: string; count: number; ms: number; at: number }
  | { type: "step"; taskId: string; index: number; step: Step; ok: boolean; ms: number; at: number }
  | { type: "approval-requested"; taskId: string; approvalId: string; summary: string; channel: Channel; at: number }
  | { type: "approval-resolved"; taskId: string; approvalId: string; decision: Decision; at: number }
  | {
      type: "handoff-requested";
      taskId: string;
      handoffId: string;
      reason: string;
      url: string;
      portalUrl: string;
      channel: Channel;
      at: number;
    }
  | { type: "handoff-resolved"; taskId: string; handoffId: string; outcome: HandoffOutcome; at: number }
  | { type: "task-finished"; taskId: string; status: TaskStatus; summary: string; aiCalls: number; ms: number; mode: TaskMode; channel: Channel; at: number };
