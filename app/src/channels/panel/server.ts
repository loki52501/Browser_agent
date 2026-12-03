import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Response } from "express";
import type {
  ApprovalLevel,
  Channel,
  Step,
  TaskEvent,
  TaskMode,
  TerminalTaskStatus,
} from "../../model/types";
import type { Runner } from "../../runner/Runner";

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

const MAX_BUFFERED_EVENTS = 500;
const MAX_HISTORY_RUNS = 20;
const MAX_TIMELINE_ITEMS = 150;

function formatStep(step: Step): string {
  switch (step.action) {
    case "click":
      return `Click "${step.name}"`;
    case "fill":
      return `Fill "${step.name}" with "${step.value}"`;
    case "select":
      return `Select "${step.value}" in "${step.name}"`;
    case "navigate":
      return `Open ${step.url}`;
    case "press":
      return `Press "${step.key}"`;
    case "scroll": {
      const t = step.target;
      if (!t) return `Scroll ${step.direction}`;
      if ("role" in t) return `Scroll ${step.direction} in "${t.name}"`;
      return `Scroll ${step.direction} at (${Math.round(t.x)}, ${Math.round(t.y)})`;
    }
    case "back":
      return "Go back";
    case "wait":
      return `Wait ${step.ms} ms`;
    case "click_at":
      return `Click at (${Math.round(step.x)}, ${Math.round(step.y)}): ${step.describe}`;
    case "wait_for": {
      const what = step.appears ? `"${step.appears.name}"` : step.text !== undefined ? `"${step.text}"` : step.url ?? "the page";
      return `Wait for ${what}`;
    }
    case "pick_date":
      return `Pick ${step.date} in "${step.name}"`;
    case "dialog":
      return step.accept ? "Accept the dialog" : "Dismiss the dialog";
    case "route":
      return `Run saved route ${step.skillId}`;
  }
}

/**
 * Folds an ordered stream of `TaskEvent`s into a serializable `PanelState`.
 */
export function summariseEvents(events: readonly TaskEvent[]): PanelState {
  let current: PanelState["current"] = null;
  let currentTaskId: string | null = null;
  let queued: PanelQueuedTask[] = [];
  let lastAiRun: PanelState["lastAiRun"] = null;
  let lastReplay: PanelState["lastReplay"] = null;

  for (const event of events) {
    switch (event.type) {
      case "task-queued": {
        if (!queued.some((q) => q.taskId === event.taskId)) {
          queued.push({
            taskId: event.taskId,
            goal: event.goal,
            channel: event.channel,
            at: event.at,
          });
        }
        break;
      }

      case "task-started": {
        queued = queued.filter((q) => q.taskId !== event.taskId);
        currentTaskId = event.taskId;
        current = {
          taskId: event.taskId,
          goal: event.goal,
          mode: event.mode,
          channel: event.channel,
          steps: [],
          aiCalls: 0,
          turns: 0,
          notes: {
            criteria: [],
            checked: [],
            next: null,
          },
          retrieval: null,
          waitingFor: null,
          waitingQuestion: null,
          handoff: null,
          startedAt: event.at,
          finished: null,
        };
        break;
      }

      case "ai-call": {
        if (current && currentTaskId === event.taskId) {
          current.aiCalls += 1;
          current.turns = Math.max(current.turns, event.turn);
        }
        break;
      }

      case "step": {
        if (current && currentTaskId === event.taskId) {
          current.steps.push({
            text: formatStep(event.step),
            ok: event.ok,
            status: event.status,
            ms: event.ms,
          });
        }
        break;
      }

      case "note-added": {
        if (current && currentTaskId === event.taskId) {
          if (event.kind === "criteria") {
            if (!current.notes.criteria.includes(event.text)) {
              current.notes.criteria.push(event.text);
            }
          } else if (event.kind === "checked") {
            current.notes.checked.push(event.text);
          } else if (event.kind === "next") {
            current.notes.next = event.text;
          }
        }
        break;
      }

      case "retrieval": {
        if (current && currentTaskId === event.taskId) {
          current.retrieval = {
            turn: event.turn,
            packedCount: event.packedCount,
            totalTokens: event.totalTokens,
            cacheHit: event.cacheHit,
            site: event.signature.site,
            pageType: event.signature.pageType,
            phase: event.signature.phase,
          };
        }
        break;
      }

      case "approval-requested": {
        if (current && currentTaskId === event.taskId) {
          current.waitingFor = event.summary;
        }
        break;
      }

      case "approval-resolved": {
        if (current && currentTaskId === event.taskId) {
          current.waitingFor = null;
        }
        break;
      }

      case "handoff-requested": {
        if (current && currentTaskId === event.taskId) {
          current.handoff = {
            reason: event.reason,
            url: event.url,
            portalUrl: event.portalUrl,
          };
        }
        break;
      }

      case "handoff-resolved": {
        if (current && currentTaskId === event.taskId) {
          current.handoff = null;
        }
        break;
      }

      case "question-asked": {
        if (current && currentTaskId === event.taskId) {
          current.waitingQuestion = event.question;
        }
        break;
      }

      case "question-answered": {
        if (current && currentTaskId === event.taskId) {
          current.waitingQuestion = null;
        }
        break;
      }

      case "task-finished": {
        queued = queued.filter((q) => q.taskId !== event.taskId);
        if (current && currentTaskId === event.taskId) {
          current.turns = event.turns;
          current.waitingFor = null;
          current.waitingQuestion = null;
          current.handoff = null;
          current.finished = {
            status: event.status,
            summary: event.summary,
            ms: event.ms,
            turns: event.turns,
          };
        }
        if (event.status === "done") {
          const runStats = {
            ms: event.ms,
            aiCalls:
              current && currentTaskId === event.taskId ? current.aiCalls : 0,
            turns: event.turns,
          };
          if (event.mode === "ai") {
            lastAiRun = runStats;
          } else if (event.mode === "replay") {
            lastReplay = runStats;
          }
        }
        break;
      }
    }
  }

  return { current, queued, lastAiRun, lastReplay };
}

function createEmptyAnalytics(taskId: string): ActiveRunAnalytics {
  return {
    taskId,
    model: null,
    tokens: { input: 0, output: 0, cacheRead: 0 },
    aiLatencyMs: 0,
    stepLatencyMs: 0,
    stepCounts: { total: 0, ok: 0, failed: 0, unknown: 0 },
    steps: [],
    aiCalls: [],
    retrievals: [],
    approval: null,
  };
}

/**
 * Builds the full monitoring dashboard payload from buffered `TaskEvent`s,
 * including detailed active-run analytics, timeline, and completed run history.
 */
export function buildPanelDashboard(
  events: readonly TaskEvent[]
): PanelDashboard {
  const state = summariseEvents(events);
  const runMeta = new Map<
    string,
    {
      goal: string;
      channel: Channel;
      mode: TaskMode;
      aiCalls: number;
      stepCount: number;
      failedSteps: number;
      tokensTotal: number;
    }
  >();
  const history: CompletedRunRecord[] = [];
  let active: ActiveRunAnalytics | null = null;
  let timeline: TimelineItem[] = [];
  let timelineSeq = 0;

  const pushTimeline = (item: Omit<TimelineItem, "id">) => {
    timelineSeq += 1;
    timeline.push({ id: `tl-${timelineSeq}`, ...item });
    if (timeline.length > MAX_TIMELINE_ITEMS) {
      timeline.splice(0, timeline.length - MAX_TIMELINE_ITEMS);
    }
  };

  for (const event of events) {
    switch (event.type) {
      case "task-started": {
        runMeta.set(event.taskId, {
          goal: event.goal,
          channel: event.channel,
          mode: event.mode,
          aiCalls: 0,
          stepCount: 0,
          failedSteps: 0,
          tokensTotal: 0,
        });
        active = createEmptyAnalytics(event.taskId);
        timeline = [];
        pushTimeline({
          kind: "task",
          title: `Task started (${event.mode.toUpperCase()})`,
          detail: `${event.channel}: ${event.goal}`,
          status: "info",
          at: event.at,
        });
        break;
      }

      case "retrieval": {
        if (active && active.taskId === event.taskId) {
          active.retrievals.push({
            turn: event.turn,
            site: event.signature.site,
            url: event.signature.url,
            pageType: event.signature.pageType,
            phase: event.signature.phase,
            tags: [...event.signature.tags],
            packedCount: event.packedCount,
            totalTokens: event.totalTokens,
            cacheHit: event.cacheHit,
            at: event.at,
          });
          pushTimeline({
            kind: "memory",
            title: `Memory retrieval · T${event.turn}`,
            detail: `${event.signature.site} [${event.signature.pageType}/${event.signature.phase}] · ${event.packedCount} items · ${event.totalTokens} tok${event.cacheHit ? " · cache hit" : ""}`,
            status: event.cacheHit ? "ok" : "info",
            at: event.at,
          });
        }
        break;
      }

      case "ai-call": {
        const meta = runMeta.get(event.taskId);
        if (meta) {
          meta.aiCalls += 1;
          meta.tokensTotal += event.inputTokens + event.outputTokens;
        }
        if (active && active.taskId === event.taskId) {
          active.model = event.model;
          active.tokens.input += event.inputTokens;
          active.tokens.output += event.outputTokens;
          active.tokens.cacheRead += event.cacheReadTokens;
          active.aiLatencyMs += event.ms;
          active.aiCalls.push({
            turn: event.turn,
            model: event.model,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            cacheReadTokens: event.cacheReadTokens,
            ms: event.ms,
            at: event.at,
          });
          pushTimeline({
            kind: "ai",
            title: `AI decision · T${event.turn}`,
            detail: `${event.model} · ${event.inputTokens} in / ${event.outputTokens} out (${event.cacheReadTokens} cached)`,
            status: "info",
            ms: event.ms,
            at: event.at,
          });
        }
        break;
      }

      case "step": {
        const meta = runMeta.get(event.taskId);
        if (meta) {
          meta.stepCount += 1;
          if (!event.ok) meta.failedSteps += 1;
        }
        if (active && active.taskId === event.taskId) {
          const text = formatStep(event.step);
          active.stepLatencyMs += event.ms;
          active.stepCounts.total += 1;
          if (event.status === "ok") {
            active.stepCounts.ok += 1;
          } else if (event.status === "failed") {
            active.stepCounts.failed += 1;
          } else {
            active.stepCounts.unknown += 1;
          }
          active.steps.push({
            index: event.index,
            turn: event.turn,
            action: event.step.action,
            text,
            ok: event.ok,
            status: event.status,
            ms: event.ms,
            error: event.error,
            at: event.at,
          });
          pushTimeline({
            kind: "step",
            title: `#${event.index + 1} ${event.step.action.toUpperCase()} · T${event.turn}`,
            detail: event.error ? `${text} — ${event.error}` : text,
            status:
              event.status === "ok"
                ? "ok"
                : event.status === "failed"
                  ? "fail"
                  : "warn",
            ms: event.ms,
            at: event.at,
          });
        }
        break;
      }

      case "note-added": {
        if (active && active.taskId === event.taskId) {
          pushTimeline({
            kind: "note",
            title: `Note (${event.kind})`,
            detail: event.text,
            status: event.kind === "checked" ? "ok" : "info",
            at: event.at,
          });
        }
        break;
      }

      case "approval-requested": {
        if (active && active.taskId === event.taskId) {
          active.approval = {
            approvalId: event.approvalId,
            level: event.level,
            summary: event.summary,
            approvalUrl: event.approvalUrl,
          };
          pushTimeline({
            kind: "gate",
            title: `Approval requested (${event.level})`,
            detail: event.summary,
            status: "warn",
            at: event.at,
          });
        }
        break;
      }

      case "approval-resolved": {
        if (active && active.taskId === event.taskId) {
          active.approval = null;
          pushTimeline({
            kind: "gate",
            title: `Approval ${event.status}`,
            detail: `Request ${event.approvalId}`,
            status: event.status === "approved" ? "ok" : "fail",
            at: event.at,
          });
        }
        break;
      }

      case "handoff-requested": {
        if (active && active.taskId === event.taskId) {
          pushTimeline({
            kind: "portal",
            title: "Verification handoff requested",
            detail: event.reason,
            status: "warn",
            at: event.at,
          });
        }
        break;
      }

      case "handoff-resolved": {
        if (active && active.taskId === event.taskId) {
          pushTimeline({
            kind: "portal",
            title: `Verification handoff ${event.status}`,
            detail: `Session ${event.handoffId}`,
            status: event.status === "resumed" ? "ok" : "warn",
            at: event.at,
          });
        }
        break;
      }

      case "question-asked": {
        if (active && active.taskId === event.taskId) {
          pushTimeline({
            kind: "ask",
            title: "Question asked",
            detail: event.question,
            status: "warn",
            at: event.at,
          });
        }
        break;
      }

      case "question-answered": {
        if (active && active.taskId === event.taskId) {
          pushTimeline({
            kind: "ask",
            title: "Owner answered",
            detail: event.answer,
            status: "ok",
            at: event.at,
          });
        }
        break;
      }

      case "task-finished": {
        const meta = runMeta.get(event.taskId);
        history.unshift({
          taskId: event.taskId,
          goal: meta?.goal ?? state.current?.goal ?? "Task",
          mode: event.mode,
          channel: event.channel,
          status: event.status,
          summary: event.summary,
          turns: event.turns,
          aiCalls: meta?.aiCalls ?? 0,
          stepCount: meta?.stepCount ?? 0,
          failedSteps: meta?.failedSteps ?? 0,
          tokensTotal: meta?.tokensTotal ?? 0,
          ms: event.ms,
          finishedAt: event.at,
        });
        if (history.length > MAX_HISTORY_RUNS) {
          history.length = MAX_HISTORY_RUNS;
        }
        if (active && active.taskId === event.taskId) {
          active.approval = null;
          pushTimeline({
            kind: "done",
            title: `Task finished (${event.status})`,
            detail: event.summary,
            status:
              event.status === "done"
                ? "ok"
                : event.status === "failed"
                  ? "fail"
                  : "warn",
            ms: event.ms,
            at: event.at,
          });
        }
        break;
      }
    }
  }

  return { state, active, history, timeline };
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.join(currentDir, "public", "index.html");

interface PanelController {
  router: express.Router;
  close(): void;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function createPanelController(runner: Runner): PanelController {
  const router = express.Router();
  router.use(express.json({ limit: "32kb" }));
  const events: TaskEvent[] = [];
  const sseClients = new Set<Response>();

  const hydrateFromRunnerStatus = async (state: PanelState): Promise<void> => {
    const runnerStatus = await runner.status();
    if (
      !state.current &&
      runnerStatus.activeTaskId &&
      runnerStatus.status !== "idle" &&
      runnerStatus.goal &&
      runnerStatus.channel
    ) {
      state.current = {
        taskId: runnerStatus.activeTaskId,
        goal: runnerStatus.goal,
        mode: "ai",
        channel: runnerStatus.channel,
        steps: [],
        aiCalls: 0,
        turns: 0,
        notes: { criteria: [], checked: [], next: null },
        retrieval: null,
        waitingFor: null,
        waitingQuestion: runnerStatus.pendingQuestion,
        handoff: null,
        startedAt: Date.now(),
        finished: null,
      };
    }
  };

  const unsubscribe = runner.onEvent((event) => {
    events.push(event);
    if (events.length > MAX_BUFFERED_EVENTS) {
      events.splice(0, events.length - MAX_BUFFERED_EVENTS);
    }
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(payload);
      }
    }
  });

  router.get("/", (_req, res) => {
    res.sendFile(indexHtmlPath);
  });

  router.get("/state", async (_req, res) => {
    const state = summariseEvents(events);
    await hydrateFromRunnerStatus(state);
    res.json(state);
  });

  router.get("/api/dashboard", async (_req, res) => {
    const dashboard = buildPanelDashboard(events);
    await hydrateFromRunnerStatus(dashboard.state);
    if (!dashboard.active && dashboard.state.current) {
      dashboard.active = createEmptyAnalytics(dashboard.state.current.taskId);
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(dashboard);
  });

  router.get("/api/browser/frame", async (_req, res) => {
    const frame = await runner.captureLiveView?.();
    if (!frame || frame.png.length === 0) {
      res.status(204).end();
      return;
    }

    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Page-Url", sanitizeHeaderValue(frame.url));
    res.setHeader("X-Viewport-Width", String(frame.viewport.width));
    res.setHeader("X-Viewport-Height", String(frame.viewport.height));
    res.setHeader("X-Captured-At", String(frame.capturedAt));
    res.send(frame.png);
  });

  router.post("/api/task", async (req, res) => {
    const raw =
      typeof req.body?.goal === "string"
        ? req.body.goal
        : typeof req.body?.text === "string"
          ? req.body.text
          : "";
    const text = raw.trim();
    if (!text) {
      res.status(400).json({ error: "Task goal is required." });
      return;
    }
    const result = await runner.submitMessage({ channel: "panel", text });
    res.json(result);
  });

  router.post("/api/cancel", async (_req, res) => {
    const cancelled = await runner.cancelActive();
    res.json({ cancelled });
  });

  router.post("/api/replay", async (_req, res) => {
    const result = await runner.replayLastSkill("panel");
    res.json(result);
  });

  router.post("/api/answer", async (req, res) => {
    const answer =
      typeof req.body?.answer === "string" ? req.body.answer.trim() : "";
    if (!answer) {
      res.status(400).json({ error: "Answer is required." });
      return;
    }
    const taskId =
      typeof req.body?.taskId === "string" ? req.body.taskId.trim() : "";
    if (taskId) {
      const ok = await runner.answerQuestion(taskId, answer);
      res.json({ ok });
      return;
    }
    const result = await runner.submitMessage({
      channel: "panel",
      text: answer,
    });
    res.json(result);
  });

  router.post("/api/approval", async (req, res) => {
    const approvalId =
      typeof req.body?.approvalId === "string"
        ? req.body.approvalId.trim()
        : "";
    const decision = req.body?.decision;
    if (!approvalId || (decision !== "approve" && decision !== "deny")) {
      res
        .status(400)
        .json({ error: "Valid approvalId and decision (approve|deny) are required." });
      return;
    }
    const ok = await runner.resolveOneTapApproval(approvalId, decision);
    res.json({ ok });
  });

  router.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    sseClients.add(res);
    req.on("close", () => {
      sseClients.delete(res);
      if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return {
    router,
    close() {
      unsubscribe();
      for (const res of sseClients) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      sseClients.clear();
    },
  };
}

/**
 * Creates an Express router serving the stage panel UI, `/state`, and `/events` SSE stream.
 */
export function createPanelRouter(runner: Runner): express.Router {
  return createPanelController(runner).router;
}

/**
 * Starts the standalone web panel HTTP server wired exclusively to `Runner`.
 */
export function startPanel(
  port: number,
  runner: Runner
): Promise<{ url: string; close(): Promise<void> }> {
  const app = express();
  const controller = createPanelController(runner);
  app.use(controller.router);

  return new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      controller.close();
      reject(err);
    };

    const server = app.listen(port, "127.0.0.1", (err?: Error) => {
      if (err) {
        rejectOnce(err);
        return;
      }
      if (settled) return;

      const address = server.address();
      if (!address || typeof address === "string") {
        rejectOnce(new Error(`Panel server on port ${port} did not bind to an address`));
        return;
      }

      settled = true;
      const url = `http://127.0.0.1:${address.port}`;
      resolve({
        url,
        close: () =>
          new Promise<void>((res, rej) => {
            controller.close();
            server.close((closeErr) => (closeErr ? rej(closeErr) : res()));
            server.closeAllConnections?.();
          }),
      });
    });
    server.on("error", rejectOnce);
  });
}
