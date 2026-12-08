/**
 * The console's model: what the running task is waiting on, how steps are filtered, and the
 * live feed folded into helper cards and cost per task.
 */
import type { ActiveRunAnalytics, LiveEvent, PanelState } from "../api/types";
import type { Tone } from "./domain";

export const CHANNEL_LABELS: Record<string, string> = {
  phone: "Phone call",
  telegram: "Telegram",
  terminal: "Terminal",
  panel: "Web panel",
};

export const RESULT_LABELS: Record<string, string> = {
  done: "Done",
  unconfirmed: "Unconfirmed",
  could_not: "Could not finish",
  cancelled: "Cancelled",
  failed: "Failed",
};

export const TIMELINE_KIND_LABELS: Record<string, string> = {
  task: "task",
  memory: "memory",
  ai: "model",
  step: "step",
  note: "note",
  gate: "approval",
  portal: "portal",
  ask: "question",
  done: "finished",
};

export const channelLabel = (c: string) => CHANNEL_LABELS[c] ?? c;
export const resultLabel = (s: string) => RESULT_LABELS[s] ?? s.replace(/_/g, " ");

/** done green, failed red, unconfirmed amber (it needs a look), the rest neutral. */
export function resultTone(status: string): Tone {
  if (status === "done") return "done";
  if (status === "failed") return "failed";
  if (status === "unconfirmed") return "needs";
  return "neutral";
}

type Current = NonNullable<PanelState["current"]>;

/** Where the task on screen stands. Only one wait is shown in the status, in this order. */
export type Phase =
  | { kind: "idle" }
  | { kind: "finished"; status: string }
  | { kind: "approval" }
  | { kind: "question" }
  | { kind: "handoff" }
  | { kind: "running" };

export function phaseOf(cur: Current | null): Phase {
  if (!cur) return { kind: "idle" };
  if (cur.finished) return { kind: "finished", status: cur.finished.status };
  if (cur.waitingFor) return { kind: "approval" };
  if (cur.waitingQuestion) return { kind: "question" };
  if (cur.handoff) return { kind: "handoff" };
  return { kind: "running" };
}

export const PHASE_LABEL: Record<Exclude<Phase["kind"], "finished" | "idle">, string> = {
  approval: "Needs your approval",
  question: "Needs your answer",
  handoff: "Needs you in the browser",
  running: "Running",
};

export type StepRow = ActiveRunAnalytics["steps"][number];

/** The step list: the detailed one when the dashboard has it, else the summary's. */
export function stepsOf(cur: Current | null, active: ActiveRunAnalytics | null): StepRow[] {
  if (active && active.steps.length > 0) return active.steps;
  return (cur?.steps ?? []).map((s, i) => ({ index: i, turn: 1, action: "click", text: s.text, ok: s.ok, status: s.status, ms: s.ms, at: 0 }));
}

export type StepFilter = "all" | "failed" | "click" | "fill" | "navigate" | "other";

export const STEP_FILTERS: Array<{ value: StepFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "failed", label: "Failed" },
  { value: "click", label: "Click" },
  { value: "fill", label: "Fill" },
  { value: "navigate", label: "Navigate" },
  { value: "other", label: "Other" },
];

const FILTER_ACTIONS: Record<"click" | "fill" | "navigate", string[]> = {
  click: ["click"],
  fill: ["fill", "select"],
  navigate: ["navigate", "back"],
};
const NAMED = Object.values(FILTER_ACTIONS).flat();

export function filterSteps(steps: StepRow[], filter: StepFilter, search: string): StepRow[] {
  const q = search.trim().toLowerCase();
  return steps.filter((s) => {
    if (filter === "failed" && s.ok) return false;
    if ((filter === "click" || filter === "fill" || filter === "navigate") && !FILTER_ACTIONS[filter].includes(s.action)) return false;
    if (filter === "other" && NAMED.includes(s.action)) return false;
    return !q || `${s.text} ${s.action} ${s.error ?? ""}`.toLowerCase().includes(q);
  });
}

export interface HelperCard {
  agent: string;
  brief: string;
  status: string;
  step: string | null;
  screenshotUrl: string | null;
  at: number;
}

/** The live feed, folded: helper cards and model cost by trace (a task's trace id is its task id). */
export interface LiveState {
  helpers: Record<string, Record<string, HelperCard>>;
  /** Cost of each model call, by trace then span, so a resent event is not counted twice. */
  cost: Record<string, Record<string, number>>;
  /** Final cost of a trace once its summary is written. */
  summaryCost: Record<string, number>;
  /** Counts summaries written, so lists from the database know to reload. */
  summaries: number;
}

export const EMPTY_LIVE: LiveState = { helpers: {}, cost: {}, summaryCost: {}, summaries: 0 };

export function foldLive(state: LiveState, event: LiveEvent, at = Date.now()): LiveState {
  switch (event.type) {
    case "helper": {
      const cards = state.helpers[event.traceId] ?? {};
      const prev = cards[event.agent];
      const card: HelperCard = {
        agent: event.agent,
        brief: event.brief || prev?.brief || "",
        status: event.status,
        step: event.step ?? (event.status === "running" ? (prev?.step ?? null) : null),
        screenshotUrl: event.screenshotUrl ?? prev?.screenshotUrl ?? null,
        at,
      };
      return { ...state, helpers: { ...state.helpers, [event.traceId]: { ...cards, [event.agent]: card } } };
    }
    case "span": {
      const { span } = event;
      if (span.kind !== "llm" || !span.costUsd) return state;
      const costs = state.cost[span.traceId] ?? {};
      return { ...state, cost: { ...state.cost, [span.traceId]: { ...costs, [span.spanId]: span.costUsd } } };
    }
    case "trace":
      return {
        ...state,
        summaryCost: { ...state.summaryCost, [event.summary.traceId]: event.summary.costUsd },
        summaries: state.summaries + 1,
      };
    default:
      return state;
  }
}

export function costOf(state: LiveState, traceId: string): number | null {
  if (traceId in state.summaryCost) return state.summaryCost[traceId]!;
  const costs = state.cost[traceId];
  return costs ? Object.values(costs).reduce((a, b) => a + b, 0) : null;
}

/** Helper number for sorting and labels: "helper-3" is 3. */
export function helperNumber(agent: string): number {
  return Number(agent.replace(/^helper-/, "")) || 0;
}
