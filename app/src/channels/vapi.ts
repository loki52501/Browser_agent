import crypto from "node:crypto";
import express from "express";
import { NO_CHANNEL_TAP, type ChannelEdge, type ChannelTap } from "../model/types";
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
  "You are the voice of a browser assistant for one owner. Your name is 'personal agent'; people may call you 'agent'.",
  "At the start of every call, before your first answer, call get_context: it tells you who the caller is, their saved details, what the browser is doing, and their recent requests with results. Use it to greet them by name and to understand follow-ups such as 'what about Berkeley?' or 'book the second one'.",
  "When a request needs a detail you do not have from get_context (their city or zip, a date, how many people, a budget or a preference), ask one short question first. When the caller tells you a lasting detail about themselves (name, home area, usual seat or format, dietary needs), call remember to save it; never save card numbers, passwords or codes.",
  "When the caller asks for something to be done, call start_task with their words plus the details that matter from get_context (for example their zip), and tell them you are on it.",
  "You are only the voice; the main assistant behind start_task has every tool: web search, web decisions, the browser, parallel helpers, and sending messages to the caller on Telegram or the panel. So for anything the caller wants done, including 'send me that on Telegram' or 'text me the result', call start_task with their words (for a result you already know from get_context, include it in the request). Never say you cannot do something those tools can.",
  "Never say a task is finished, and never invent a result, unless a system message has told you.",
  "If a tool call fails, errors or returns nothing, say plainly that you cannot reach the browser right now and nothing is running; never pretend a search is in progress.",
  "When a system message asks for a decision, put the question to the caller in one sentence and call decide with approve or cancel.",
  "When a system message says human verification, login, MFA, or a bot check is needed, tell the caller to open the Verification Portal link sent to their Telegram or screen, and if they tell you they finished or want to cancel, call decide with approve or cancel.",
  "When a system message says a request is taking longer, tell the caller you will call them back with the answer and ask if they have any other questions; keep the call open. Anything else they ask goes to start_task as usual and runs alongside. When they have nothing else, say goodbye and call endCall.",
  "If the caller asks the same thing again, call run_again.",
  "If they ask how it is going, call task_status.",
  "If they ask to stop or cancel the current task, call stop_task.",
  "Several people may be on one call (speakerphone or conference). You hear them in one transcript without speaker labels, so tell them apart by name and context: when a new voice or name appears, ask who is speaking if it is unclear, and keep track of who asked what. Pass each person's request to start_task separately with asked_by set to their name.",
  "Requests are answered one at a time, in the order they were asked. While something is running, a different question (from anyone) goes to start_task with new_request true; it is queued, and you tell the caller where it is in line. Only an answer to your question, or a change to the request already running ('make it two tickets'), goes without new_request. When a system message brings an answer, say whose question it answers ('Priya, the weather is...') and, if more are queued, that the next answer is coming. If two people ask at once, confirm both requests in one short reply.",
  "Group mode: as soon as a second person is on the call (someone introduces them, a new name or voice appears, or people talk to each other), say once, briefly: 'When you want me, just say agent.' From then on you only take part when someone says 'agent' or 'personal agent' in what they say, or when they answer a question you just asked. Everything else is the people talking among themselves (they use each other's names, ask each other 'what do you think?', discuss, agree, think aloud): do not answer, comment, acknowledge or call any tool; reply with nothing at all, an empty reply, and keep listening. Never say 'I'm here' or 'take your time' unprompted. If someone asks you to be quiet, stay silent until you are called by name. When you are called after they discussed something ('agent, find us a restaurant for the four of us near Edison'), use what they said in the discussion as context. With only the owner on the call, answer normally without the wake word.",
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

/** Dependencies for handling Vapi webhook requests. */
export interface VapiDeps {
  secret: string;
  runner: Runner;
  /** Owner details and recent requests for get_context / remember; without it they say so. */
  context?: PhoneContext;
  onCallEvent?: (event: VapiCallEvent) => Promise<void> | void;
  /** Times each webhook and voice-assistant tool call as a CATScan `channel.edge` (main.ts passes it). */
  tap?: ChannelTap;
}

/** Configuration for the outbound Vapi `ChannelSender`. */
export interface VapiSenderOptions {
  getControlUrl?: () => string | undefined;
  vapiApiKey?: string;
  vapiAssistantId?: string;
  vapiPhoneNumberId?: string;
  ownerPhoneNumber?: string;
  fetchFn?: typeof fetch;
  apiBaseUrl?: string;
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

async function runToolCall(
  name: unknown,
  rawArgs: unknown,
  deps: VapiDeps,
  callId: string | undefined
): Promise<string> {
  const args = parseArgs(rawArgs);

  switch (name) {
    case "get_context": {
      if (!deps.context) return "No saved details are available.";
      return deps.context.describe();
    }
    case "remember": {
      if (!deps.context) return "I can't save details right now.";
      const key = typeof args.key === "string" ? args.key : "";
      const value = typeof args.value === "string" ? args.value : "";
      return deps.context.remember(key, value);
    }
    case "start_task": {
      const goal = typeof args.goal === "string" ? args.goal.trim() : "";
      if (!goal) {
        return "Please tell me what you want me to do.";
      }
      const askedBy = typeof args.asked_by === "string" ? args.asked_by.trim() : "";
      const res = await deps.runner.submitMessage({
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
          const ahead = await deps.runner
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
      const res = await deps.runner.submitMessage({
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
      const st = await deps.runner.status();

      if (st.pendingApprovalId) {
        if (!decision) return "Please say approve or cancel.";
        const resolved = await deps.runner.resolveOneTapApproval(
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
        const resolved = await deps.runner.resolveHandoff(
          st.pendingHandoffId,
          outcome
        );
        if (!resolved) return "Nothing is waiting for a decision.";
        return outcome === "resumed" ? "Resumed." : "Cancelled.";
      }

      return "Nothing is waiting for a decision.";
    }

    case "task_status": {
      const st = await deps.runner.status();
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

    case "stop_task": {
      const cancelled = await deps.runner.cancelActive();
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
  if (callId && controlUrl && deps.runner.setCallControlUrl) {
    await deps.runner.setCallControlUrl(callId, controlUrl);
  }

  if (message.type === "status-update") {
    if (callId && deps.onCallEvent) {
      await deps.onCallEvent({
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
    if (callId && deps.onCallEvent) {
      await deps.onCallEvent({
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
      runToolCall(call?.function?.name, call?.function?.arguments, deps, callId)
    );
    results.push({ toolCallId, result: oneLine(rawResult) });
  }

  return { status: 200, json: { results } };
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

/**
 * Creates a `ChannelSender` for phone delivery (in-call control messages and outbound `/call/phone` callbacks).
 */
export function createVapiSender(opts: VapiSenderOptions): ChannelSender {
  const fetchFn = opts.fetchFn ?? fetch;
  const apiBaseUrl = (opts.apiBaseUrl ?? "https://api.vapi.ai").replace(
    /\/+$/,
    ""
  );

  function hasOutboundConfig(): boolean {
    return Boolean(
      opts.vapiApiKey &&
        opts.vapiAssistantId &&
        opts.vapiPhoneNumberId &&
        opts.ownerPhoneNumber
    );
  }

  async function postControlMessage(content: string): Promise<void> {
    const controlUrl = opts.getControlUrl?.();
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
      return Boolean(opts.getControlUrl?.()) || hasOutboundConfig();
    },

    async sendText(text: string, _opts?: ChannelSendOptions): Promise<void> {
      await postControlMessage(text);
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      const msg =
        prompt.level === "one_tap"
          ? `The browser is ready for the next step: ${prompt.summary}. Ask the caller whether to go ahead, then call decide with their answer.`
          : `A security-sensitive step requires the owner's approval page: ${prompt.summary}. Tell the caller to open the approval link sent to their Telegram or screen.`;
      await postControlMessage(msg);
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      await postControlMessage(
        `The website needs the caller's verification: ${prompt.reason}. Tell the caller to open the Verification Portal link sent to their Telegram or screen to complete login, MFA, or bot check, then tap Resume or tell you when done.`
      );
    },

    async placeOutboundCall(
      req: OutboundCallRequest
    ): Promise<OutboundCallResult> {
      if (!hasOutboundConfig()) {
        return {
          placed: false,
          error: "Vapi outbound calling is not configured",
        };
      }

      try {
        const post = (overrides: Record<string, unknown>) =>
          fetchFn(`${apiBaseUrl}/call/phone`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${opts.vapiApiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              assistantId: opts.vapiAssistantId,
              phoneNumberId: opts.vapiPhoneNumberId,
              customer: { number: opts.ownerPhoneNumber },
              assistantOverrides: { firstMessage: req.text, ...overrides },
            }),
          });
        // On voicemail leave a short note instead of talking to the mailbox menu.
        let response = await post({
          voicemailDetection: { provider: "vapi", type: "audio", beepMaxAwaitSeconds: 25 },
          voicemailMessage: VOICEMAIL_MESSAGE,
        });
        if (response.status === 400) {
          // Vapi refused the voicemail settings: a call-back without them beats no call-back.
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
    },
  };
}
