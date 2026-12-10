import type { InviteSent, LinkChannel } from "../../model/types";
import { prepareRequest } from "./intake";
import type { VoiceCaller } from "./VoiceProvider";

/** A function the voice model can call: provider-neutral; each provider wraps it in its own format. */
export interface VoiceToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * The voice model's tools. It only talks and calls these: all work goes through start_task to the
 * runner, and it has no browser or web tool of its own.
 */
export const VOICE_TOOLS: readonly VoiceToolSpec[] = [
  {
    name: "get_context",
    description:
      "Get what you know about the caller: saved details (name, home area, preferences), what the browser is doing now, and their recent requests with results. Call at the start of every call.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "remember",
    description:
      "Save a lasting detail about the caller for future calls and tasks, e.g. key 'home_zip' value '94103', key 'seat_preference' value 'middle, not front row'. Never save card numbers, passwords or codes.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Short name of the detail, e.g. name, home_zip, seat_preference." },
        value: { type: "string", description: "The detail as the caller said it." },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "prepare_request",
    description:
      "Before starting anything to be booked, bought or reserved, get what to ask the caller: which details their saved preferences already answer, and which to ask, in order.",
    parameters: {
      type: "object",
      properties: {
        request: { type: "string", description: "The caller's request in their own words." },
      },
      required: ["request"],
    },
  },
  {
    name: "start_task",
    description:
      "Start a new browser task using the caller's request in their own words.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "The caller's request in their own words.",
        },
        new_request: {
          type: "boolean",
          description:
            "true when this is a separate request (a different question, or another person's request) while something is already running: it is queued and answered after the earlier ones, in order. Leave false when the caller answers your question or changes the request already running.",
        },
        asked_by: {
          type: "string",
          description:
            "When more than one person is on the call: the name of the person asking (as they introduced themselves or were addressed). Leave out on a one-person call.",
        },
      },
      required: ["goal"],
    },
  },
  {
    name: "run_again",
    description:
      "Replay the last completed browser skill without calling the planner.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "decide",
    description:
      "Approve or cancel the browser action currently waiting for the caller's decision, or resume/cancel after human verification.",
    parameters: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          enum: ["approve", "cancel"],
          description:
            "Whether to approve/resume or cancel the pending action.",
        },
      },
      required: ["decision"],
    },
  },
  {
    name: "task_status",
    description:
      "Check whether the browser assistant is idle, running a task, or waiting for approval or verification.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "invite_user",
    description:
      "Invite a person to get their own account. Call only after reading the number back digit by digit and the caller confirming it. The single-use link goes to the caller's own Telegram or email, never into this call.",
    parameters: {
      type: "object",
      properties: {
        phone: { type: "string", description: "The invited person's phone number with country code, e.g. +14155550123." },
        role: { type: "string", enum: ["member", "admin"], description: "member unless the caller asks for admin." },
        deliver: {
          type: "string",
          enum: ["telegram", "email"],
          description: "Where the caller gets the link: telegram (default) or email when they ask for email.",
        },
      },
      required: ["phone"],
    },
  },
  {
    name: "stop_task",
    description: "Stop or cancel the currently active browser task.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

export function oneLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").trim();
}

export function parseArgs(raw: unknown): Record<string, unknown> {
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

/** Where a link went, as the assistant says it: Telegram unless it went by email, or the panel screen when neither. */
function linkPlace(sentTo: LinkChannel | undefined): string {
  return sentTo === "email" ? "email" : sentTo === "telegram" ? "Telegram" : "Telegram or screen";
}

/** A number read out digit by digit: "+14155550123" is "plus 1 4 1 5 ...". */
export function spokenDigits(phone: string): string {
  return phone.replace(/^\+/, "plus ").replace(/(\d)(?=\d)/g, "$1 ");
}

/** What the assistant says about an invite. The outcome has no link, so none can be spoken. */
export function inviteSpeech(sent: InviteSent): string {
  if (sent.kind === "refused") return `No invite was sent: ${sent.reason}`;
  return `Done. The invite for ${spokenDigits(sent.phone)} as ${sent.role === "admin" ? "an admin" : "a member"} was sent to your ${sent.to === "telegram" ? "Telegram" : "email"}. It works once, for 7 days. Tell the caller where it went; never read a link.`;
}

/**
 * Runs one voice tool for a caller, whatever the provider: every tool reaches the same runner,
 * memory and invite handlers, and its result is what the voice model is told.
 */
export async function runVoiceTool(
  name: unknown,
  rawArgs: unknown,
  caller: Extract<VoiceCaller, { kind: "user" }>,
  callId: string | undefined
): Promise<string> {
  const args = parseArgs(rawArgs);

  switch (name) {
    case "get_context": {
      if (!caller.context) return "No saved details are available.";
      return caller.context.describe();
    }
    case "remember": {
      if (!caller.context) return "I can't save details right now.";
      const key = typeof args.key === "string" ? args.key : "";
      const value = typeof args.value === "string" ? args.value : "";
      return caller.context.remember(key, value);
    }
    case "prepare_request": {
      const request = typeof args.request === "string" ? args.request.trim() : "";
      if (!request) return "Tell me the caller's request first.";
      return caller.context ? caller.context.prepare(request) : prepareRequest(request, []);
    }
    case "start_task": {
      const goal = typeof args.goal === "string" ? args.goal.trim() : "";
      if (!goal) {
        return "Please tell me what you want me to do.";
      }
      const askedBy = typeof args.asked_by === "string" ? args.asked_by.trim() : "";
      const res = await caller.runner.submitMessage({
        channel: "phone",
        callId,
        text: goal,
        ...(askedBy ? { askedBy } : {}),
        ...(args.new_request === true ? { newRequest: true } : {}),
      });
      switch (res.action) {
        case "started_task":
          return "Started.";
        case "queued_task": {
          const ahead = await caller.runner
            .status()
            .then((st) => (st.activeTaskId ? 1 : 0) + Math.max(0, st.queuedCount - 1))
            .catch(() => 0);
          return ahead > 0
            ? `Queued. ${ahead} earlier request${ahead === 1 ? " is" : "s are"} answered first, then this one.`
            : "Queued; it is answered next.";
        }
        case "injected_to_active":
          return "Sent to the request already running.";
        case "answered_question":
          return "Got your answer, continuing.";
        case "replayed_skill":
          return "Replaying the last order.";
        case "cancelled":
          return "Cancelled.";
        case "rejected_secret":
          return res.reason;
        case "replied":
          return res.reply;
      }
    }

    case "run_again": {
      const res = await caller.runner.submitMessage({
        channel: "phone",
        callId,
        text: "again",
      });
      if (res.action === "replayed_skill") {
        return "Replaying the last order.";
      }
      if (res.action === "queued_task") {
        return "Busy with another task.";
      }
      if (res.action === "replied") {
        return res.reply;
      }
      return "Started.";
    }

    case "decide": {
      const decision =
        args.decision === "approve" || args.decision === "cancel"
          ? args.decision
          : null;
      const st = await caller.runner.status();

      if (st.pendingApprovalId) {
        if (!decision) return "Please say approve or cancel.";
        const resolved = await caller.runner.resolveOneTapApproval(
          st.pendingApprovalId,
          decision === "approve" ? "approve" : "deny"
        );
        if (!resolved) {
          return "Approval requires the secure web page or is no longer pending.";
        }
        return decision === "approve" ? "Approved." : "Cancelled.";
      }

      if (st.pendingHandoffId) {
        if (!decision) return "Please say approve to resume or cancel.";
        const outcome = decision === "approve" ? "resumed" : "cancelled";
        const resolved = await caller.runner.resolveHandoff(
          st.pendingHandoffId,
          outcome
        );
        if (!resolved) return "Nothing is waiting for a decision.";
        return outcome === "resumed" ? "Resumed." : "Cancelled.";
      }

      return "Nothing is waiting for a decision.";
    }

    case "task_status": {
      const st = await caller.runner.status();
      if (st.status === "idle") {
        return "No task is running right now.";
      }
      if (st.status === "waiting_approval") {
        return st.goal
          ? oneLine(`Waiting for your approval on: ${st.goal}.`)
          : "Waiting for your approval.";
      }
      if (st.status === "waiting_handoff") {
        return st.goal
          ? oneLine(
              `Waiting for you to complete verification in the portal for: ${st.goal}.`
            )
          : "Waiting for you to complete verification in the portal.";
      }
      if (st.status === "waiting_user") {
        return st.pendingQuestion
          ? oneLine(`Waiting for your answer: ${st.pendingQuestion}`)
          : "Waiting for your answer.";
      }
      if (st.status === "queued") {
        return st.goal
          ? oneLine(`A task is queued: ${st.goal}.`)
          : "A task is queued.";
      }
      return st.goal
        ? oneLine(`Currently working on: ${st.goal}.`)
        : "Currently working on a task.";
    }

    case "invite_user": {
      if (!caller.invite) return "Invites cannot be made on this call.";
      const phone = typeof args.phone === "string" ? args.phone : "";
      if (!phone.trim()) return "Ask for the person's phone number with the country code first.";
      const sent = await caller.invite({
        phone,
        ...(typeof args.role === "string" ? { role: args.role } : {}),
        ...(args.deliver === "email" || args.deliver === "telegram" ? { deliver: args.deliver } : {}),
      });
      return inviteSpeech(sent);
    }

    case "stop_task": {
      const cancelled = await caller.runner.cancelActive();
      return cancelled
        ? "Cancelled the current task."
        : "No task is running right now.";
    }

    default:
      return "Unknown tool.";
  }
}
