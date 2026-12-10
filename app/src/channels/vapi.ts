import crypto from "node:crypto";
import express from "express";
import { NO_CHANNEL_TAP, type ChannelEdge, type ChannelTap } from "../model/types";
import { voiceSystemPrompt, VOICEMAIL_MESSAGE } from "./voice/prompt";
import { oneLine, runVoiceTool, VOICE_TOOLS } from "./voice/tools";
import type { VoiceCallEvent, VoiceCaller, VoiceCallRef, VoiceInboundDeps, VoicePlaceCall, VoiceProvider } from "./voice/VoiceProvider";
import type { ChannelSender, OutboundCallResult } from "./Channel";
import { createVoiceSender, type VoiceSenderOptions } from "./voice/sender";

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

/** System prompt configured on the Vapi voice assistant (turn-taking mode). */
export const VAPI_SYSTEM_PROMPT = voiceSystemPrompt("vapi");

export { VOICEMAIL_MESSAGE };

/** Function tool definitions registered with the Vapi assistant: Vapi's hang-up, then the shared voice tools. */
export const VAPI_TOOLS: object[] = [
  // Vapi's built-in hang-up, for when the caller has nothing else after a call-back promise.
  { type: "endCall" },
  ...VOICE_TOOLS.map((fn) => ({ type: "function", function: fn, messages: [{ type: "request-start", content: "" }] })),
];

/** Lifecycle event emitted from Vapi webhook call reports. */
export type VapiCallEvent = VoiceCallEvent;

/** The call a webhook is about, as Vapi describes it. `number` is the other end: the caller, or whom we called. */
export type VapiCallRef = VoiceCallRef;

/** Spoken to a number no account has verified, which then hangs up. */
export const UNKNOWN_CALLER_TEXT =
  "This number has no account with this agent. Ask your admin for an invite. Goodbye.";

/** What the assistant's tools answer on a call that cannot act for anyone. */
export const UNKNOWN_CALLER_REPLY = `This phone number has no account here, so nothing can be done for this caller. Say: "${UNKNOWN_CALLER_TEXT}" Then call endCall.`;
export const CODE_CALL_REPLY = "This call only reads a verification code, which was already spoken. Say goodbye, then call endCall.";

/** Who a call acts for; see `VoiceCaller`. */
export type VapiCaller = VoiceCaller;

/** Dependencies for handling Vapi webhook requests. */
export interface VapiDeps {
  secret: string;
  /** Resolves each webhook's call to the user it acts for. */
  callerOf: (call: VapiCallRef) => Promise<VapiCaller>;
  /** Posts to a live call's control URL (default: fetch). */
  postControl?: (controlUrl: string, payload: Record<string, unknown>) => Promise<void>;
  /** Says a line, then ends the call (default: Vapi's `say` with endCallAfterSpoken through postControl). */
  hangUp?: (controlUrl: string, sayFirst: string) => Promise<void>;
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
export interface VapiSenderOptions extends VapiOutboundConfig, VoiceSenderOptions {}

function secretsEqual(expected: string, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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
      runVoiceTool(call?.function?.name, call?.function?.arguments, caller, callId)
    );
    results.push({ toolCallId, result: oneLine(rawResult) });
  }

  return { status: 200, json: { results } };
}

function defaultPostControl(controlUrl: string, payload: Record<string, unknown>): Promise<void> {
  return postVapiControl(fetch, controlUrl, payload);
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
    const hangUp =
      deps.hangUp ??
      ((url: string, content: string) =>
        (deps.postControl ?? defaultPostControl)(url, { type: "say", content, endCallAfterSpoken: true }));
    await hangUp(controlUrl, caller.hangUpWith).catch(() => undefined);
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

/** Vapi's live-call control: a message the assistant says in its own words, or a line said before hanging up. */
async function postVapiControl(fetchFn: typeof fetch, controlUrl: string, payload: Record<string, unknown>): Promise<void> {
  const response = await fetchFn(controlUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Vapi control POST failed with HTTP ${response.status}`);
  }
}

/**
 * Vapi as a `VoiceProvider`: its webhook, its per-call control URL and its `/call/phone`.
 * "vapi" and "vapi_live" run the same code; they differ only in the assistant's model, set by vapi-sync.
 */
export class VapiVoiceProvider implements VoiceProvider {
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly config: VapiOutboundConfig & { secret?: string; hangUpAfterMs?: number },
    readonly name: "vapi" | "vapi_live" = "vapi"
  ) {
    this.fetchFn = config.fetchFn ?? fetch;
  }

  inbound(deps: VoiceInboundDeps): express.Router | undefined {
    if (!this.config.secret) return undefined;
    return createVapiRouter({
      ...deps,
      secret: this.config.secret,
      postControl: (url, payload) => postVapiControl(this.fetchFn, url, payload),
      hangUp: (url, sayFirst) => this.endCall(url, sayFirst),
    });
  }

  /** GPT-Live on Vapi takes no `add-message`: its speaker gets `append-context` instructions instead. */
  speak(controlUrl: string, content: string): Promise<void> {
    return postVapiControl(
      this.fetchFn,
      controlUrl,
      this.name === "vapi_live"
        ? { type: "append-context", kind: "instructions", content }
        : { type: "add-message", message: { role: "system", content }, triggerResponseEnabled: true }
    );
  }

  /** GPT-Live on Vapi has no `say`: it is asked to say the line and hang up, and the call is ended anyway shortly after. */
  async endCall(controlUrl: string, sayFirst?: string): Promise<void> {
    if (!sayFirst) return postVapiControl(this.fetchFn, controlUrl, { type: "end-call" });
    if (this.name === "vapi") {
      return postVapiControl(this.fetchFn, controlUrl, { type: "say", content: sayFirst, endCallAfterSpoken: true });
    }
    await this.speak(controlUrl, `Say exactly this, then call endCall: "${sayFirst}"`);
    const timer = setTimeout(() => {
      void postVapiControl(this.fetchFn, controlUrl, { type: "end-call" }).catch(() => undefined);
    }, this.config.hangUpAfterMs ?? 15_000);
    timer.unref?.();
  }

  canCall(): boolean {
    return vapiCanCall(this.config);
  }

  /**
   * On "vapi" the text is the first thing said. On "vapi_live" a call-back waits for the person to
   * speak, and the request and its answer reach the prompt as callback_goal and callback_answer.
   * On voicemail a short note is left instead of talking to the mailbox menu.
   */
  placeOutboundCall(req: VoicePlaceCall): Promise<OutboundCallResult> {
    return placeVapiCall(this.config, req.number, req.text, {
      voicemailDetection: { provider: "vapi", type: "audio", beepMaxAwaitSeconds: 25 },
      voicemailMessage: VOICEMAIL_MESSAGE,
      ...(this.name === "vapi_live" && req.callback
        ? {
            firstMessageMode: "assistant-waits-for-user",
            variableValues: { callback_goal: req.callback.goal, callback_answer: req.callback.answer },
          }
        : {}),
    });
  }
}

/**
 * Creates a `ChannelSender` for phone delivery (in-call control messages and outbound `/call/phone`
 * call-backs), each to the message's own user: their live call, or their verified number.
 */
export function createVapiSender(opts: VapiSenderOptions): ChannelSender {
  return createVoiceSender(new VapiVoiceProvider(opts), opts);
}
