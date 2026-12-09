import crypto from "node:crypto";
import express from "express";
import { NO_CHANNEL_TAP, type ChannelEdge, type ChannelTap, type InviteAsk, type InviteSent, type LinkChannel, type UserId } from "../model/types";
import type { Runner } from "../runner/Runner";
import type { PhoneContext } from "./phoneContext";
import type {
  ChannelApprovalPrompt,
  ChannelHandoffPrompt,
  ChannelSendOptions,
  ChannelSender,
  OutboundCallRequest,
  OutboundCallResult,
} from "./Channel";

/** Initial spoken greeting configured on the Vapi assistant. */
export const VAPI_FIRST_MESSAGE =
  "Hi, it's your personal agent. What should I do?";

/** What callers say to address the assistant when several people are on the call. */
export const VAPI_WAKE_WORDS = ["agent", "personal agent"] as const;

/**
 * Live-conversation turn taking, synced to the Vapi assistant: the caller can talk over the
 * assistant at any time (the greeting included) and it stops within a fraction of a second.
 * numWords 0 = stop on voice activity (0.2s of speech) rather than waiting for words;
 * short acknowledgements ("okay", "yeah") still do not cut it off (Vapi's default list).
 */
export const VAPI_TURN_TAKING = {
  firstMessageInterruptionsEnabled: true,
  stopSpeakingPlan: { numWords: 0, voiceSeconds: 0.2, backoffSeconds: 1 },
  // Patient end-of-turn detection: people thinking aloud ("I would like to know about... um")
  // are not cut into fragments that each get an answer. LiveKit's conservative preset.
  startSpeakingPlan: {
    waitSeconds: 0.8,
    smartEndpointingPlan: { provider: "livekit", waitFunction: "700 + 4000 * max(0, x-0.5)" },
  },
} as const;

/** System prompt configured on the Vapi voice assistant. */
export const VAPI_SYSTEM_PROMPT = [
  "You are the voice of a browser assistant; each person with an account has their own, and the number calling tells which. Your name is 'personal agent'; people may call you 'agent'.",
  "If a tool result says this number has no account, or that this call only reads a code, say that in one sentence, then call endCall; do nothing else.",
  "At the start of every call, before your first answer, call get_context: it tells you who the caller is, their saved details, what the browser is doing, and their recent requests with results. Use it to greet them by name and to understand follow-ups such as 'what about Berkeley?' or 'book the second one'.",
  "When a request needs a detail you do not have from get_context (their city or zip, a date, how many people, a budget or a preference), ask one short question first. When the caller tells you a lasting detail about themselves (name, home area, usual seat or format, dietary needs), call remember to save it; never save card numbers, passwords or codes.",
  "When the caller asks for something to be done, call start_task with their words plus the details that matter from get_context (for example their zip), and tell them you are on it.",
  "You are only the voice; the main assistant behind start_task has every tool: web search, web decisions, the browser, parallel helpers, and sending messages to the caller on Telegram or the panel. So for anything the caller wants done, including 'send me that on Telegram' or 'text me the result', call start_task with their words (for a result you already know from get_context, include it in the request). Never say you cannot do something those tools can.",
  "Never say a task is finished, and never invent a result, unless a system message has told you.",
  "If a tool call fails, errors or returns nothing, say plainly that you cannot reach the browser right now and nothing is running; never pretend a search is in progress.",
  "When a system message asks for a decision, put the question to the caller in one sentence and call decide with approve or cancel.",
  "When a system message says human verification, login, MFA, or a bot check is needed, tell the caller where the Verification Portal link was sent (Telegram, email or their screen, as the message says), never reading the link itself, and if they tell you they finished or want to cancel, call decide with approve or cancel.",
  "When a system message says a request is taking longer, tell the caller you will call them back with the answer and ask if they have any other questions; keep the call open. Anything else they ask goes to start_task as usual and runs alongside. When they have nothing else, say goodbye and call endCall.",
  "When the caller asks you to invite someone (give a person an account or access), never use start_task for it. Ask for the person's phone number with the country code, read it back digit by digit, and call invite_user only after the caller says it is right. The role is member unless the caller says admin. The link goes to the caller's own Telegram, or their email if they ask for email; never read a link or code aloud, only say where it was sent, as the tool result tells you.",
  "If the caller asks the same thing again, call run_again.",
  "If they ask how it is going, call task_status.",
  "If they ask to stop or cancel the current task, call stop_task.",
  "Several people may be on one call (speakerphone or conference). You hear them in one transcript without speaker labels, so tell them apart by name and context: when a new voice or name appears, ask who is speaking if it is unclear, and keep track of who asked what. Pass each person's request to start_task separately with asked_by set to their name.",
  "Requests are answered one at a time, in the order they were asked. While something is running, a different question (from anyone) goes to start_task with new_request true; it is queued, and you tell the caller where it is in line. Only an answer to your question, or a change to the request already running ('make it two tickets'), goes without new_request. When a system message brings an answer, say whose question it answers ('Priya, the weather is...') and, if more are queued, that the next answer is coming. If two people ask at once, confirm both requests in one short reply.",
  "Group mode: as soon as a second person is on the call (someone introduces them, a new name or voice appears, or people talk to each other), say once, briefly: 'When you want me, just say agent.' From then on you only take part when someone says 'agent' or 'personal agent' in what they say, or when they answer a question you just asked. Everything else is the people talking among themselves (they use each other's names, ask each other 'what do you think?', discuss, agree, think aloud): do not answer, comment, acknowledge or call any tool; reply with nothing at all, an empty reply, and keep listening. Never say 'I'm here' or 'take your time' unprompted. If someone asks you to be quiet, stay silent until you are called by name. When you are called after they discussed something ('agent, find us a restaurant for the four of us near Edison'), use what they said in the discussion as context. With only the caller on the call, answer normally without the wake word.",
  "This is a live conversation. If someone starts talking while you speak, you are cut off: do not repeat or finish what you were saying; listen, then answer what they just said. Only go back to your unfinished point if it still matters, in one short sentence. Never talk over the caller.",
  "Keep every reply under two sentences.",
].join(" ");

/** Left on voicemail when a call-back is not answered (the full answer also goes to Telegram). */
export const VOICEMAIL_MESSAGE =
  "Hi, it's your personal agent. I have an update on your request and sent the details to your Telegram. Call me back any time.";

/** Function tool definitions registered with the Vapi assistant. */
export const VAPI_TOOLS: object[] = [
  // Vapi's built-in hang-up, for when the caller has nothing else after a call-back promise.
  { type: "endCall" },
  {
    type: "function",
    function: {
      name: "get_context",
      description:
        "Get what you know about the caller: saved details (name, home area, preferences), what the browser is doing now, and their recent requests with results. Call at the start of every call.",
      parameters: { type: "object", properties: {} },
    },
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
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
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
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
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
      name: "run_again",
      description:
        "Replay the last completed browser skill without calling the planner.",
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
            description:
              "Whether to approve/resume or cancel the pending action.",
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
      description:
        "Check whether the browser assistant is idle, running a task, or waiting for approval or verification.",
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
    messages: [{ type: "request-start", content: "" }],
  },
  {
    type: "function",
    function: {
      name: "stop_task",
      description: "Stop or cancel the currently active browser task.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
    messages: [{ type: "request-start", content: "" }],
  },
];

/** Lifecycle event emitted from Vapi webhook call reports. */
export type VapiCallEvent =
  | {
      type: "status-update";
      vapiCallId: string;
      status: string;
      controlUrl?: string;
    }
  | {
      type: "end-of-call-report";
      vapiCallId: string;
      endedReason?: string;
      transcript?: string;
    };

/** The call a webhook is about, as Vapi describes it. `number` is the other end: the caller, or whom we called. */
export interface VapiCallRef {
  id?: string;
  number?: string;
  controlUrl?: string;
}

/** Spoken to a number no account has verified, which then hangs up. */
export const UNKNOWN_CALLER_TEXT =
  "This number has no account with this agent. Ask your admin for an invite. Goodbye.";

/** What the assistant's tools answer on a call that cannot act for anyone. */
export const UNKNOWN_CALLER_REPLY = `This phone number has no account here, so nothing can be done for this caller. Say: "${UNKNOWN_CALLER_TEXT}" Then call endCall.`;
export const CODE_CALL_REPLY = "This call only reads a verification code, which was already spoken. Say goodbye, then call endCall.";

/**
 * Who a call acts for. A verified number reaches its user's harness: their runner, their
 * memory, their call-backs. Anything else is refused, and `hangUpWith` is spoken before Vapi
 * ends the call.
 */
export type VapiCaller =
  | {
      kind: "user";
      runner: Runner;
      /** The caller's details and recent requests for get_context / remember; without it they say so. */
      context?: PhoneContext;
      onCallEvent?: (event: VapiCallEvent) => Promise<void> | void;
      /** invite_user for this caller: the link goes to their own Telegram or email, never into the call. */
      invite?: (ask: InviteAsk) => Promise<InviteSent>;
    }
  | { kind: "refused"; reply: string; hangUpWith?: string };

/** Dependencies for handling Vapi webhook requests. */
export interface VapiDeps {
  secret: string;
  /** Resolves each webhook's call to the user it acts for. */
  callerOf: (call: VapiCallRef) => Promise<VapiCaller>;
  /** Posts to a live call's control URL (default: fetch). */
  postControl?: (controlUrl: string, payload: Record<string, unknown>) => Promise<void>;
  /** Times each webhook and voice-assistant tool call as a CATScan `channel.edge` (main.ts passes it). */
  tap?: ChannelTap;
}

/** Vapi's outbound calling: the key, the assistant that talks, and the number it calls from. */
export interface VapiOutboundConfig {
  vapiApiKey?: string;
  vapiAssistantId?: string;
  vapiPhoneNumberId?: string;
  fetchFn?: typeof fetch;
  apiBaseUrl?: string;
}

/** Configuration for the outbound Vapi `ChannelSender`. */
export interface VapiSenderOptions extends VapiOutboundConfig {
  /** The control URL of this user's live call, if they are on one. */
  getControlUrl?: (userId: UserId) => string | undefined | Promise<string | undefined>;
  /** The user's verified number; a call-back for a user with none is not placed. */
  phoneOf: (userId: UserId) => Promise<string | null>;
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

async function runToolCall(
  name: unknown,
  rawArgs: unknown,
  caller: Extract<VapiCaller, { kind: "user" }>,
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

/**
 * Validates and dispatches an inbound Vapi webhook payload (`tool-calls`, `status-update`, `end-of-call-report`).
 */
export async function handleVapiWebhook(
  body: unknown,
  secretHeader: string | undefined,
  deps: VapiDeps
): Promise<{ status: number; json: unknown }> {
  // The body is never recorded: its type, the call id and the outcome only.
  const rawType = (body as { message?: { type?: unknown } } | null)?.message?.type;
  const type = typeof rawType === "string" ? rawType.slice(0, 40) : "unknown";
  return (deps.tap ?? NO_CHANNEL_TAP)({ channel: "phone", type }, async (edge) => {
    const res = await routeVapiWebhook(body, secretHeader, deps, edge);
    edge.set({ status: res.status, ...(res.status === 401 ? { outcome: "unauthorized" } : {}) });
    return res;
  });
}

async function routeVapiWebhook(
  body: unknown,
  secretHeader: string | undefined,
  deps: VapiDeps,
  edge: ChannelEdge
): Promise<{ status: number; json: unknown }> {
  if (!secretsEqual(deps.secret, secretHeader)) {
    return { status: 401, json: {} };
  }

  if (!body || typeof body !== "object") {
    return { status: 200, json: {} };
  }

  const message = (body as { message?: Record<string, any> }).message;
  if (!message || typeof message !== "object") {
    return { status: 200, json: {} };
  }

  const callId =
    typeof message.call?.id === "string" && message.call.id.length > 0
      ? message.call.id
      : undefined;
  const controlUrl =
    typeof message.call?.monitor?.controlUrl === "string" &&
    message.call.monitor.controlUrl.length > 0
      ? message.call.monitor.controlUrl
      : undefined;

  if (callId) edge.set({ callId });
  // The other end of the call: the caller, or whom we called. Vapi puts it on the call and on the message.
  const rawNumber = message.call?.customer?.number ?? message.customer?.number;
  const caller = await deps.callerOf({
    id: callId,
    number: typeof rawNumber === "string" && rawNumber.length > 0 ? rawNumber : undefined,
    controlUrl,
  });
  edge.set({ caller: caller.kind });
  if (caller.kind === "refused") {
    return refuseCall(message, caller, controlUrl, deps);
  }

  if (callId && controlUrl && caller.runner.setCallControlUrl) {
    await caller.runner.setCallControlUrl(callId, controlUrl);
  }

  if (message.type === "status-update") {
    if (callId && caller.onCallEvent) {
      await caller.onCallEvent({
        type: "status-update",
        vapiCallId: callId,
        status:
          typeof message.status === "string" ? message.status : "unknown",
        controlUrl,
      });
    }
    return { status: 200, json: {} };
  }

  if (message.type === "end-of-call-report") {
    if (callId && caller.onCallEvent) {
      await caller.onCallEvent({
        type: "end-of-call-report",
        vapiCallId: callId,
        endedReason:
          typeof message.endedReason === "string"
            ? message.endedReason
            : undefined,
        transcript:
          typeof message.transcript === "string"
            ? message.transcript
            : undefined,
      });
    }
    return { status: 200, json: {} };
  }

  if (message.type !== "tool-calls") {
    return { status: 200, json: {} };
  }

  const toolCallList = Array.isArray(message.toolCallList)
    ? message.toolCallList
    : [];
  const results: { toolCallId: string; result: string }[] = [];

  for (const call of toolCallList) {
    const toolCallId = typeof call?.id === "string" ? call.id : "";
    const toolName = typeof call?.function?.name === "string" ? call.function.name.slice(0, 40) : "unknown";
    const rawResult = await (deps.tap ?? NO_CHANNEL_TAP)({ channel: "phone", type: `tool ${toolName}` }, () =>
      runToolCall(call?.function?.name, call?.function?.arguments, caller, callId)
    );
    results.push({ toolCallId, result: oneLine(rawResult) });
  }

  return { status: 200, json: { results } };
}

async function defaultPostControl(controlUrl: string, payload: Record<string, unknown>): Promise<void> {
  const response = await fetch(controlUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Vapi control POST failed with HTTP ${response.status}`);
  }
}

/**
 * A call that acts for no one: every tool answers with the refusal and runs nothing, and once the
 * call is live the refusal is spoken and Vapi hangs up.
 */
async function refuseCall(
  message: Record<string, any>,
  caller: Extract<VapiCaller, { kind: "refused" }>,
  controlUrl: string | undefined,
  deps: VapiDeps
): Promise<{ status: number; json: unknown }> {
  if (message.type === "status-update" && message.status === "in-progress" && controlUrl && caller.hangUpWith) {
    await (deps.postControl ?? defaultPostControl)(controlUrl, {
      type: "say",
      content: caller.hangUpWith,
      endCallAfterSpoken: true,
    }).catch(() => undefined);
  }
  if (message.type !== "tool-calls") {
    return { status: 200, json: {} };
  }
  const toolCallList = Array.isArray(message.toolCallList) ? message.toolCallList : [];
  return {
    status: 200,
    json: {
      results: toolCallList.map((call: any) => ({
        toolCallId: typeof call?.id === "string" ? call.id : "",
        result: caller.reply,
      })),
    },
  };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Creates an Express router for Vapi webhook callbacks (portal routes are mounted separately in `main.ts`).
 */
export function createVapiRouter(deps: VapiDeps): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: "5mb" }));

  const handler: express.RequestHandler = async (req, res) => {
    const secretHeader =
      firstHeader(req.headers["x-vapi-secret"]) ??
      firstHeader(req.headers["x-demo-secret"]);
    const result = await handleVapiWebhook(req.body, secretHeader, deps);
    res.status(result.status).json(result.json);
  };

  router.post("/vapi", handler);
  router.post("/", handler);
  return router;
}

/** Spoken by the call that reads a verification code: each digit, twice. */
export function codeCallText(code: string): string {
  const digits = code.split("").join(", ");
  return `Hi, this is your personal agent with your verification code. Your code is ${digits}. Again, your code is ${digits}. Goodbye.`;
}

/**
 * Places a call through Vapi's `/call/phone` with the configured assistant, saying `firstMessage`
 * first. `extras` go into the assistant overrides; when Vapi refuses them (HTTP 400) the call is
 * placed again with the first message alone, since a plain call beats none.
 */
async function placeVapiCall(
  config: VapiOutboundConfig,
  number: string,
  firstMessage: string,
  extras: Record<string, unknown>
): Promise<OutboundCallResult> {
  if (!config.vapiApiKey || !config.vapiAssistantId || !config.vapiPhoneNumberId) {
    return { placed: false, error: "Vapi outbound calling is not configured" };
  }
  const fetchFn = config.fetchFn ?? fetch;
  const apiBaseUrl = (config.apiBaseUrl ?? "https://api.vapi.ai").replace(/\/+$/, "");
  try {
    const post = (overrides: Record<string, unknown>) =>
      fetchFn(`${apiBaseUrl}/call/phone`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.vapiApiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          assistantId: config.vapiAssistantId,
          phoneNumberId: config.vapiPhoneNumberId,
          customer: { number },
          assistantOverrides: { firstMessage, ...overrides },
        }),
      });
    let response = await post(extras);
    if (response.status === 400) {
      response = await post({});
    }

    if (!response.ok) {
      return {
        placed: false,
        error: `Vapi /call/phone failed with HTTP ${response.status}`,
      };
    }

    const data = (await response.json()) as { id?: string };
    return {
      placed: true,
      vapiCallId: typeof data.id === "string" ? data.id : undefined,
    };
  } catch (err) {
    return {
      placed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** True when Vapi can place outbound calls at all. */
export function vapiCanCall(config: VapiOutboundConfig): boolean {
  return Boolean(config.vapiApiKey && config.vapiAssistantId && config.vapiPhoneNumberId);
}

/**
 * Calls a number and reads a verification code: on voicemail the code is left as the message, and
 * the call ends within a minute whatever the person says.
 */
export function createVapiCodeCaller(
  config: VapiOutboundConfig
): (phone: string, code: string) => Promise<OutboundCallResult> {
  return (phone, code) => {
    const text = codeCallText(code);
    return placeVapiCall(config, phone, text, {
      voicemailDetection: { provider: "vapi", type: "audio", beepMaxAwaitSeconds: 25 },
      voicemailMessage: text,
      maxDurationSeconds: 60,
    });
  };
}

/**
 * Creates a `ChannelSender` for phone delivery (in-call control messages and outbound `/call/phone`
 * call-backs), each to the message's own user: their live call, or their verified number.
 */
export function createVapiSender(opts: VapiSenderOptions): ChannelSender {
  const fetchFn = opts.fetchFn ?? fetch;

  async function postControlMessage(userId: UserId, content: string): Promise<void> {
    const controlUrl = await opts.getControlUrl?.(userId);
    if (!controlUrl) {
      throw new Error("No active Vapi call controlUrl");
    }
    const response = await fetchFn(controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "add-message",
        message: { role: "system", content },
        triggerResponseEnabled: true,
      }),
    });
    if (!response.ok) {
      throw new Error(`Vapi control POST failed with HTTP ${response.status}`);
    }
  }

  return {
    channel: "phone",

    isConfigured(): boolean {
      return Boolean(opts.getControlUrl) || vapiCanCall(opts);
    },

    async sendText(text: string, sendOpts: ChannelSendOptions): Promise<void> {
      await postControlMessage(sendOpts.userId, text);
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      const msg =
        prompt.level === "one_tap"
          ? `The browser is ready for the next step: ${prompt.summary}. Ask the caller whether to go ahead, then call decide with their answer.`
          : `A security-sensitive step requires the caller's approval page: ${prompt.summary}. Tell the caller "I sent the approval link to your ${linkPlace(prompt.linksSentTo)}"; never read the link.`;
      await postControlMessage(prompt.userId, msg);
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      await postControlMessage(
        prompt.userId,
        `The website needs the caller's verification: ${prompt.reason}. Tell the caller "I sent the Verification Portal link to your ${linkPlace(prompt.linksSentTo)}"; never read the link. They open it to complete login, MFA, or bot check, then tap Resume or tell you when done.`
      );
    },

    async placeOutboundCall(
      req: OutboundCallRequest
    ): Promise<OutboundCallResult> {
      if (!vapiCanCall(opts)) {
        return {
          placed: false,
          error: "Vapi outbound calling is not configured",
        };
      }
      const number = await opts.phoneOf(req.userId);
      if (!number) {
        return { placed: false, error: "This user has no verified phone number" };
      }
      // On voicemail leave a short note instead of talking to the mailbox menu.
      return placeVapiCall(opts, number, req.text, {
        voicemailDetection: { provider: "vapi", type: "audio", beepMaxAwaitSeconds: 25 },
        voicemailMessage: VOICEMAIL_MESSAGE,
      });
    },
  };
}
