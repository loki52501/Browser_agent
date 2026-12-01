import crypto from "node:crypto";
import express from "express";
import type { Approvals } from "../approvals";
import type { Engine } from "../engine/Engine";
import type { EventBus } from "../events";
import type { Handoffs } from "../handoff";
import { createPortalRouter } from "../portal/router";
import type { Runner } from "../runner";
import type { TaskEvent } from "../types";

export const VAPI_FIRST_MESSAGE = "Hi, your browser is ready. What should I do?";

export const VAPI_SYSTEM_PROMPT = [
  "You are the voice of a browser assistant.",
  "When the caller asks for something to be done, call start_task with their words and tell them you are on it.",
  "Never say a task is finished, and never invent a result, unless a system message has told you.",
  "When a system message asks for a decision, put the question to the caller in one sentence and call decide with approve or cancel.",
  "When a system message says human verification, login, MFA, or a bot check is needed, tell the caller to open the Verification Portal link sent to their Telegram or screen, and if they tell you they finished or want to cancel, call decide with approve or cancel.",
  "If the caller asks for the same thing again, call run_again.",
  "If they ask how it is going, call task_status.",
  "Keep every reply under two sentences.",
].join(" ");

export const VAPI_TOOLS: object[] = [
  {
    type: "function",
    function: {
      name: "start_task",
      description: "Start a new browser task using the caller's request in their own words.",
      parameters: {
        type: "object",
        properties: {
          goal: {
            type: "string",
            description: "The caller's request in their own words.",
          },
        },
        required: ["goal"],
      },
    },
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
      name: "run_again",
      description: "Replay the last completed browser order without calling the planner.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
      name: "decide",
      description:
        "Approve or cancel the browser action currently waiting for the caller's decision, or resume/cancel after human verification.",
      parameters: {
        type: "object",
        properties: {
          decision: {
            type: "string",
            enum: ["approve", "cancel"],
            description: "Whether to approve/resume or cancel the pending action.",
          },
        },
        required: ["decision"],
      },
    },
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
      name: "task_status",
      description: "Check whether the browser assistant is idle, running a task, or waiting for approval or verification.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
    messages: [{ type: "request-start", content: "" }],
  },
];

export interface VapiDeps {
  secret: string;
  runner: Runner;
  approvals: Approvals;
  handoffs?: Handoffs;
  setControlUrl(url: string): void;
}

function secretsEqual(expected: string, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function oneLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").trim();
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function runToolCall(name: unknown, rawArgs: unknown, deps: VapiDeps): string {
  const args = parseArgs(rawArgs);

  switch (name) {
    case "start_task": {
      const goal = typeof args.goal === "string" ? args.goal.trim() : "";
      if (!goal) {
        return "Please tell me what you want me to do.";
      }
      const res = deps.runner.start(goal, "phone");
      return "busy" in res ? "Busy with another task." : "Started.";
    }

    case "run_again": {
      const res = deps.runner.replay("phone");
      if ("busy" in res) return "Busy with another task.";
      if ("none" in res) return "Nothing to replay yet.";
      return "Replaying the last order.";
    }

    case "decide": {
      const decision = args.decision === "approve" || args.decision === "cancel" ? args.decision : null;
      const pendingApproval = deps.approvals.pending();
      if (pendingApproval) {
        if (!decision) return "Please say approve or cancel.";
        const resolved = deps.approvals.resolve(pendingApproval.approvalId, decision);
        if (!resolved) return "Nothing is waiting for a decision.";
        return decision === "approve" ? "Approved." : "Cancelled.";
      }

      const pendingHandoff = deps.handoffs?.pending();
      if (pendingHandoff && deps.handoffs) {
        if (!decision) return "Please say approve to resume or cancel.";
        const outcome = decision === "approve" ? "resumed" : "cancelled";
        const resolved = deps.handoffs.resolve(pendingHandoff.handoffId, outcome);
        if (!resolved) return "Nothing is waiting for a decision.";
        return outcome === "resumed" ? "Resumed." : "Cancelled.";
      }

      return "Nothing is waiting for a decision.";
    }

    case "task_status": {
      const status = deps.runner.status();
      if (status.state === "idle") {
        return "No task is running right now.";
      }
      if (status.state === "waiting-approval") {
        return status.goal
          ? oneLine(`Waiting for your approval on: ${status.goal}.`)
          : "Waiting for your approval.";
      }
      if (status.state === "waiting-human") {
        return status.goal
          ? oneLine(`Waiting for you to complete verification in the portal for: ${status.goal}.`)
          : "Waiting for you to complete verification in the portal.";
      }
      return status.goal
        ? oneLine(`Currently working on: ${status.goal}.`)
        : "Currently working on a task.";
    }

    default:
      return "Unknown tool.";
  }
}

export async function handleVapiWebhook(
  body: any,
  secretHeader: string | undefined,
  deps: VapiDeps,
): Promise<{ status: number; json: unknown }> {
  if (!secretsEqual(deps.secret, secretHeader)) {
    return { status: 401, json: {} };
  }

  if (!body || typeof body !== "object") {
    return { status: 200, json: {} };
  }

  const message = body.message;
  if (!message || typeof message !== "object" || message.type !== "tool-calls") {
    return { status: 200, json: {} };
  }

  const controlUrl = message.call?.monitor?.controlUrl;
  if (typeof controlUrl === "string" && controlUrl.length > 0) {
    deps.setControlUrl(controlUrl);
  }

  const toolCallList = Array.isArray(message.toolCallList) ? message.toolCallList : [];
  const results = toolCallList.map((call: any) => {
    const toolCallId = typeof call?.id === "string" ? call.id : "";
    const result = oneLine(runToolCall(call?.function?.name, call?.function?.arguments, deps));
    return { toolCallId, result };
  });

  return { status: 200, json: { results } };
}

export function eventToCallMessage(e: TaskEvent): string | null {
  if (e.type === "approval-requested") {
    if (e.channel !== "phone") return null;
    return `The browser is ready for the next step: ${e.summary}. Ask the caller whether to go ahead, then call decide with their answer.`;
  }

  if (e.type === "handoff-requested") {
    if (e.channel !== "phone") return null;
    return `The website needs the caller's verification: ${e.reason}. Tell the caller to open the Verification Portal link sent to their Telegram or screen to complete login, MFA, or bot check, then tap Resume or tell you when done.`;
  }

  if (e.type === "task-finished") {
    if (e.channel !== "phone") return null;
    const seconds = (e.ms / 1000).toFixed(1);
    return `The task finished with status ${e.status}: ${e.summary}. It took ${seconds} seconds and used ${e.aiCalls} AI calls. Tell the caller.`;
  }

  return null;
}

export function startVapi(
  port: number,
  deps: {
    secret: string;
    runner: Runner;
    approvals: Approvals;
    handoffs?: Handoffs;
    engine?: Engine;
    bus: EventBus;
    post?: (url: string, body: unknown) => Promise<void>;
  },
): Promise<{ close(): Promise<void> }> {
  const app = express();
  app.use(express.json({ limit: "5mb" }));

  let controlUrl: string | undefined;

  const post =
    deps.post ??
    (async (url: string, payload: unknown) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(`Vapi control POST failed with HTTP ${response.status}`);
      }
    });

  const unsubscribe = deps.bus.on((e) => {
    const content = eventToCallMessage(e);
    if (!content || !controlUrl) return;
    const targetUrl = controlUrl;
    void post(targetUrl, {
      type: "add-message",
      message: { role: "system", content },
      triggerResponseEnabled: true,
    }).catch((err) => {
      console.error("[vapi] failed to post call message:", err instanceof Error ? err.message : String(err));
    });
  });

  if (deps.handoffs && deps.engine) {
    app.use("/portal", createPortalRouter({ handoffs: deps.handoffs, engine: deps.engine }));
  }

  app.post("/vapi", async (req, res) => {
    const rawHeader = req.headers["x-demo-secret"];
    const secretHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const result = await handleVapiWebhook(req.body, secretHeader, {
      secret: deps.secret,
      runner: deps.runner,
      approvals: deps.approvals,
      handoffs: deps.handoffs,
      setControlUrl(url: string) {
        controlUrl = url;
      },
    });
    res.status(result.status).json(result.json);
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1", () => {
      resolve({
        close: () => {
          unsubscribe();
          return new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
            server.closeAllConnections?.();
          });
        },
      });
    });
    server.on("error", (err) => {
      unsubscribe();
      reject(err);
    });
  });
}
