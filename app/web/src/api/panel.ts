/**
 * The console's client for the panel API (app/src/channels/panel/server.ts), which it uses
 * unchanged: the dashboard, the four actions, the owner's answers, the live browser picture and
 * the /events stream. Each action resolves to the line the console shows after it.
 */
import { leaveIfSignedOut } from "./session";
import type { PanelDashboard } from "./types";

/** POST /api/task and POST /api/answer without a task: what the runner did with the message. */
type SubmitResult =
  | { action: "started_task" | "queued_task" | "injected_to_active" | "answered_question" | "cancelled" | "replayed_skill"; taskId: string }
  | { action: "rejected_secret"; reason: string }
  | { action: "replied"; reply: string };

/** POST /api/replay */
type ReplayResult = { ok: true; taskId: string } | { ok: false; reason: string; message?: string };

const SUBMITTED: Record<SubmitResult["action"], string> = {
  started_task: "Started.",
  queued_task: "Queued behind the running task.",
  injected_to_active: "Added to the running task.",
  answered_question: "Answer sent.",
  cancelled: "Cancelling the task.",
  replayed_skill: "Replaying a saved skill.",
  rejected_secret: "Not sent: that looks like a passcode.",
  replied: "",
};

async function post<T>(url: string, body?: unknown): Promise<{ ok: boolean; data: T & { error?: string } }> {
  const res = await fetch(url, {
    method: "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  leaveIfSignedOut(res, data);
  return { ok: res.ok, data };
}

/** What an action did: whether the app took it, and the line the console shows. */
export interface Outcome {
  ok: boolean;
  line: string;
}

/** Runs an action; a request that never reached the app is a refusal with `offline` as its line. */
async function attempt(fn: () => Promise<Outcome>, offline: string): Promise<Outcome> {
  try {
    return await fn();
  } catch {
    return { ok: false, line: offline };
  }
}

export interface Frame {
  blob: Blob;
  url: string;
  viewport: string | null;
  capturedAt: number;
}

export const panel = {
  dashboard: async (): Promise<PanelDashboard> => {
    const res = await fetch("/api/dashboard", { cache: "no-store" });
    leaveIfSignedOut(res, null);
    if (!res.ok) throw new Error(`/api/dashboard answered ${res.status}`);
    return (await res.json()) as PanelDashboard;
  },

  run: (goal: string) =>
    attempt(async () => {
      const { ok, data } = await post<SubmitResult>("/api/task", { goal });
      if (!ok) return { ok, line: data.error ?? "Could not send the request." };
      return { ok, line: data.action === "replied" ? data.reply : SUBMITTED[data.action] };
    }, "The app did not answer. Is it running?"),

  replay: () =>
    attempt(async () => {
      const { data } = await post<ReplayResult>("/api/replay");
      if (data.ok) return { ok: true, line: "Replaying the last skill." };
      const why = data.reason === "none" ? "No saved skill to replay yet." : data.reason === "busy" ? "A task is running; stop it first." : "Could not replay.";
      return { ok: false, line: data.message ?? why };
    }, "Could not start the replay."),

  stop: () =>
    attempt(async () => {
      const { data } = await post<{ cancelled: boolean }>("/api/cancel");
      return { ok: data.cancelled, line: data.cancelled ? "Stopping the task." : "Nothing is running." };
    }, "Could not stop the task."),

  answer: (taskId: string | undefined, answer: string) =>
    attempt(async () => {
      const { ok, data } = await post<{ ok?: boolean } & Partial<SubmitResult>>("/api/answer", { taskId, answer });
      const sent = ok && data.ok !== false;
      return { ok: sent, line: sent ? "Answer sent." : (data.error ?? "Could not send the answer.") };
    }, "Could not send the answer."),

  decide: (approvalId: string, decision: "approve" | "deny") =>
    attempt(async () => {
      const { data } = await post<{ ok: boolean }>("/api/approval", { approvalId, decision });
      return { ok: data.ok, line: data.ok ? (decision === "approve" ? "Approved." : "Denied.") : "Could not update the approval." };
    }, "Could not send the decision."),

  /** The browser's picture now, or null when no page is open (204). */
  frame: async (): Promise<Frame | null> => {
    const res = await fetch(`/api/browser/frame?t=${Date.now()}`, { cache: "no-store" });
    if (res.status === 204 || !res.ok) return null;
    const w = res.headers.get("X-Viewport-Width");
    const h = res.headers.get("X-Viewport-Height");
    return {
      blob: await res.blob(),
      url: res.headers.get("X-Page-Url") ?? "",
      viewport: w && h ? `${w}×${h}` : null,
      capturedAt: Number(res.headers.get("X-Captured-At")) || Date.now(),
    };
  },
};

/** Task event types after which the browser picture is worth fetching at once. */
export const FRAME_EVENTS = new Set(["step", "handoff-requested", "approval-requested", "task-finished", "task-started"]);
