import crypto from "node:crypto";
import express from "express";
import { NO_CHANNEL_TAP, type ChannelTap } from "../../model/types";
import type { OutboundCallResult } from "../Channel";
import { voiceSystemPrompt } from "./prompt";
import { oneLine, runVoiceTool, VOICE_TOOLS } from "./tools";
import type { CallUsage, VoiceCaller, VoiceInboundDeps, VoicePlaceCall, VoiceProvider } from "./VoiceProvider";

/*
 * OpenAI GPT-Live over SIP. Every field and event name here is copied from OpenAI's docs (see
 * docs/plans/voice-duplex.md): the `live.transport.incoming` webhook, POST
 * /v1/live/sessions/{id}/accept|reject|hangup, POST /v1/live/sessions for outbound SIP, the
 * sideband at wss://api.openai.com/v1/live/sessions/{id}/attach, and Responses delegation, whose
 * function calls arrive as nested `response.output_item.done` events and are answered with
 * `response.item.create` (function_call_output) then `response.create`.
 */

/** GPT-Live price per minute (model page): active talking, and standby while inference is paused. */
export const GPT_LIVE_USD_PER_MINUTE = { active: 0.05, standby: 0.02 } as const;

/** Instructions appended to a live session are capped at 500 tokens; answers longer than this are cut. */
const MAX_APPEND_CHARS = 1800;

/** The greeting a person who calls in hears, as on Vapi. */
const INBOUND_GREETING = "The person just called you. Greet them: \"Hi, it's your personal agent. What should I do?\"";

/** The sideband: a WebSocket that carries a SIP call's events and takes commands. */
export interface LiveSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
}

export interface OpenAiLiveConfig {
  apiKey?: string;
  /** Verifies webhook deliveries (Standard Webhooks, `whsec_...`). */
  webhookSecret?: string;
  model: string;
  voice: string;
  /** The Responses model that decides which voice tool to call. */
  delegateModel: string;
  /** Outbound SIP: OpenAI dials through this trunk (`sips:` URL), from this number. */
  trunk?: { url?: string; username?: string; password?: string; callerNumber?: string };
  fetchFn?: typeof fetch;
  connect?: (url: string, headers: Record<string, string>) => LiveSocket;
  now?: () => number;
  /** How long a refused caller or a goodbye has to be heard before the line is hung up. */
  hangUpAfterMs?: number;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
}

const defaultConnect = (url: string, headers: Record<string, string>): LiveSocket =>
  // Node's WebSocket (undici) takes headers in its second argument.
  new WebSocket(url, { headers } as unknown as string[]) as unknown as LiveSocket;

/** Standard Webhooks verification: HMAC-SHA256 over "id.timestamp.body", base64 key after "whsec_", five-minute tolerance. */
export function verifyOpenAiWebhook(
  secret: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  rawBody: string,
  nowMs: number
): boolean {
  const { id, timestamp, signature } = headers;
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return signature.split(" ").some((part) => {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) return false;
    const given = Buffer.from(sig, "base64");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/** The caller's number from the SIP From header ("sip:+14155550123@host" or "<sip:...>;tag=..."). */
export function numberFromSipHeaders(headers: unknown): string | undefined {
  if (!Array.isArray(headers)) return undefined;
  const from = headers.find((h) => typeof h?.name === "string" && h.name.toLowerCase() === "from");
  const match = typeof from?.value === "string" ? /sips?:(\+?\d{6,15})@/.exec(from.value) : null;
  return match?.[1];
}

/** What one minute of each kind cost: active seconds are the billed total less the standby part. */
export function liveCallUsage(billedSeconds: number, standbySeconds: number): CallUsage {
  const standby = Math.min(Math.max(0, standbySeconds), Math.max(0, billedSeconds));
  const active = Math.max(0, billedSeconds - standby);
  const cost = (active * GPT_LIVE_USD_PER_MINUTE.active + standby * GPT_LIVE_USD_PER_MINUTE.standby) / 60;
  return {
    provider: "openai_live",
    activeSeconds: Math.round(active * 10) / 10,
    standbySeconds: Math.round(standby * 10) / 10,
    costUsd: Math.round(cost * 10_000) / 10_000,
  };
}

/** The voice tools in Responses function format, plus a hang-up the voice can call. */
function liveTools(): object[] {
  return [
    ...VOICE_TOOLS.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })),
    {
      type: "function",
      name: "endCall",
      description: "Hang up after saying goodbye, when the caller has nothing else or the call reached voicemail.",
      parameters: { type: "object", properties: {} },
    },
  ];
}

function developerMessage(text: string): object {
  return { type: "message", role: "developer", content: [{ type: "input_text", text }] };
}

/** The context a call-back starts with: no greeting; the voice waits, then gives the answer. */
export function callbackInput(req: VoicePlaceCall): object[] {
  if (req.callback) {
    return [
      developerMessage(
        `This is a call-back you placed. callback_goal: ${req.callback.goal}\ncallback_answer: ${req.callback.answer}\nWait for the person to speak first, then follow the call-back policy.`
      ),
    ];
  }
  return [developerMessage(`This is a call you placed. Wait for the person to speak first, then say you are their personal agent calling back and tell them: ${req.text}`)];
}

type UserCaller = Extract<VoiceCaller, { kind: "user" }>;

/** One live SIP call: its sideband, transcript, usage and the tool calls of each delegation. */
class LiveCall {
  readonly seen = new Set<string>();
  readonly lines: { who: "AI" | "User"; text: string }[] = [];
  readonly pending = new Map<string, Promise<void>[]>();
  billedSeconds = 0;
  standbySeconds = 0;
  standbySince: number | null = null;
  finished = false;
  opened: Promise<void>;

  constructor(
    readonly sessionId: string,
    readonly caller: UserCaller,
    readonly socket: LiveSocket
  ) {
    this.opened = new Promise((resolve) => socket.addEventListener("open", () => resolve()));
  }

  async send(event: Record<string, unknown>): Promise<void> {
    await this.opened;
    this.socket.send(JSON.stringify({ event_id: `evt_${crypto.randomUUID()}`, ...event }));
  }

  hear(who: "AI" | "User", delta: unknown): void {
    if (typeof delta !== "string" || !delta) return;
    const last = this.lines.at(-1);
    if (last?.who === who) last.text += delta;
    else this.lines.push({ who, text: delta });
  }

  transcript(): string {
    return this.lines.map((l) => `${l.who}: ${l.text.trim()}`).join("\n");
  }
}

/**
 * OpenAI GPT-Live as a `VoiceProvider`. The voice model only talks and calls the voice tools; every
 * tool call runs the same handler as on Vapi, so all work still goes through start_task to the runner.
 */
export class OpenAiLiveVoiceProvider implements VoiceProvider {
  readonly name = "openai_live" as const;
  private readonly fetchFn: typeof fetch;
  private readonly connect: (url: string, headers: Record<string, string>) => LiveSocket;
  private readonly now: () => number;
  private readonly apiBase: string;
  private readonly wsBase: string;
  private readonly calls = new Map<string, LiveCall>();
  private readonly deliveries = new Set<string>();
  private deps: VoiceInboundDeps | null = null;

  constructor(private readonly config: OpenAiLiveConfig) {
    this.fetchFn = config.fetchFn ?? fetch;
    this.connect = config.connect ?? defaultConnect;
    this.now = config.now ?? Date.now;
    this.apiBase = (config.apiBaseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.wsBase = (config.wsBaseUrl ?? "wss://api.openai.com/v1").replace(/\/+$/, "");
  }

  private get tap(): ChannelTap {
    return this.deps?.tap ?? NO_CHANNEL_TAP;
  }

  /** POST /openai/voice: OpenAI's signed webhook for incoming SIP calls. Call-backs use the same callers. */
  inbound(deps: VoiceInboundDeps): express.Router | undefined {
    this.deps = deps;
    if (!this.config.webhookSecret) return undefined;
    const router = express.Router();
    router.post("/openai/voice", express.text({ type: "*/*", limit: "1mb" }), async (req, res) => {
      const header = (name: string) => {
        const v = req.headers[name];
        return Array.isArray(v) ? v[0] : v;
      };
      const result = await this.handleWebhook(typeof req.body === "string" ? req.body : "", {
        id: header("webhook-id"),
        timestamp: header("webhook-timestamp"),
        signature: header("webhook-signature"),
      });
      res.status(result.status).json({});
    });
    return router;
  }

  /** Verifies, deduplicates and answers one webhook delivery. Its body is never logged. */
  async handleWebhook(
    rawBody: string,
    headers: { id?: string; timestamp?: string; signature?: string }
  ): Promise<{ status: number }> {
    return this.tap({ channel: "phone", type: "openai.webhook" }, async (edge) => {
      if (!verifyOpenAiWebhook(this.config.webhookSecret ?? "", headers, rawBody, this.now())) {
        edge.set({ status: 400, outcome: "unauthorized" });
        return { status: 400 };
      }
      if (this.deliveries.has(headers.id!)) return { status: 200 };
      this.deliveries.add(headers.id!);
      if (this.deliveries.size > 1000) this.deliveries.delete(this.deliveries.values().next().value!);

      let event: { type?: unknown; data?: { session_id?: unknown; sip_headers?: unknown } };
      try {
        event = JSON.parse(rawBody);
      } catch {
        return { status: 400 };
      }
      // live.call.incoming is the deprecated name of the same event.
      if (event.type !== "live.transport.incoming" && event.type !== "live.call.incoming") return { status: 200 };
      const sessionId = typeof event.data?.session_id === "string" ? event.data.session_id : "";
      if (!sessionId) return { status: 200 };
      edge.set({ callId: sessionId });
      await this.answer(sessionId, numberFromSipHeaders(event.data?.sip_headers));
      return { status: 200 };
    });
  }

  /** An incoming call: the caller's user hears their agent; anyone else hears the refusal, then the line drops. */
  private async answer(sessionId: string, number: string | undefined): Promise<void> {
    const caller = await this.callerOf({ id: sessionId, number });
    if (caller.kind === "refused") {
      if (!caller.hangUpWith) {
        await this.post(`/live/sessions/${sessionId}/reject`, { status_code: 403 });
        return;
      }
      await this.post(`/live/sessions/${sessionId}/accept`, {
        session: {
          type: "live",
          model: this.config.model,
          instructions: `Say exactly this, once, and nothing else: "${caller.hangUpWith}"`,
          audio: { output: { voice: this.config.voice } },
        },
      });
      this.hangUpLater(sessionId);
      return;
    }
    await this.post(`/live/sessions/${sessionId}/accept`, {
      session: { type: "live", ...this.sessionConfig([developerMessage(INBOUND_GREETING)]) },
    });
    await this.attach(sessionId, caller, "inbound");
  }

  private callerOf(ref: { id?: string; number?: string }): Promise<VoiceCaller> {
    if (!this.deps) return Promise.resolve({ kind: "refused", reply: "Calls are not set up." });
    return this.deps.callerOf(ref);
  }

  private sessionConfig(input: object[]): Record<string, unknown> {
    const instructions = voiceSystemPrompt("openai_live");
    return {
      model: this.config.model,
      instructions,
      input,
      audio: { output: { voice: this.config.voice } },
      delegation: {
        type: "responses",
        responses: { model: this.config.delegateModel, instructions, tools: liveTools(), tool_choice: "auto" },
      },
    };
  }

  private async post(path: string, body?: unknown): Promise<Response> {
    const res = await this.fetchFn(`${this.apiBase}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.config.apiKey ?? ""}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`OpenAI ${path.replace(/live_[\w-]+/, "{id}")} failed with HTTP ${res.status}`);
    return res;
  }

  private hangUpLater(sessionId: string): void {
    const timer = setTimeout(() => {
      void this.post(`/live/sessions/${sessionId}/hangup`).catch(() => undefined);
    }, this.config.hangUpAfterMs ?? 12_000);
    timer.unref?.();
  }

  /** Opens the sideband for a call and tells the caller's coordinator it is live. */
  private async attach(sessionId: string, caller: UserCaller, direction: "inbound" | "outbound"): Promise<void> {
    // TODO(voice-duplex): the docs name "the same connection headers" as session creation without
    // listing them; only Authorization is sent until they are confirmed.
    const socket = this.connect(`${this.wsBase}/live/sessions/${sessionId}/attach`, {
      Authorization: `Bearer ${this.config.apiKey ?? ""}`,
    });
    const call = new LiveCall(sessionId, caller, socket);
    this.calls.set(sessionId, call);
    // A failure in one event (a closed socket, a store error) must not take the process down.
    socket.addEventListener("message", (ev) => void this.onEvent(call, ev.data).catch(() => undefined));
    socket.addEventListener("close", () => void this.finish(call, "connection_lost").catch(() => undefined));
    if (direction === "inbound") await this.markLive(call);
  }

  private async markLive(call: LiveCall): Promise<void> {
    if (call.caller.runner.setCallControlUrl) await call.caller.runner.setCallControlUrl(call.sessionId, call.sessionId);
    await call.caller.onCallEvent?.({
      type: "status-update",
      vapiCallId: call.sessionId,
      status: "in-progress",
      controlUrl: call.sessionId,
    });
  }

  private async onEvent(call: LiveCall, data: unknown): Promise<void> {
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }
    // The sideband replays the last 3 seconds on attach: each event is handled once.
    if (typeof ev.event_id === "string") {
      if (call.seen.has(ev.event_id)) return;
      call.seen.add(ev.event_id);
    }
    switch (ev.type) {
      case "response.event":
        return this.onDelegationEvent(call, String(ev.delegation_id ?? ""), ev.event ?? {});
      case "session.input_transcript.delta":
        return call.hear("User", ev.delta);
      case "session.output_transcript.delta":
        return call.hear("AI", ev.delta);
      case "session.usage.updated":
        if (typeof ev.usage?.seconds === "number") call.billedSeconds = ev.usage.seconds;
        return;
      case "session.paused":
        call.standbySince = this.now();
        return;
      case "session.resumed":
        this.endStandby(call);
        return;
      case "transport.answered":
        return this.markLive(call);
      case "transport.failed":
        return this.finish(call, "transport_failed");
      case "session.closed":
        if (typeof ev.usage?.seconds === "number") call.billedSeconds = ev.usage.seconds;
        return this.finish(call, typeof ev.reason === "string" ? ev.reason : "closed");
      default:
        return;
    }
  }

  private endStandby(call: LiveCall): void {
    if (call.standbySince === null) return;
    call.standbySeconds += (this.now() - call.standbySince) / 1000;
    call.standbySince = null;
  }

  /** Function calls run as they complete; once the backend response is done, its results go back and it continues. */
  private async onDelegationEvent(call: LiveCall, delegationId: string, inner: Record<string, any>): Promise<void> {
    if (inner.type === "response.output_item.done" && inner.item?.type === "function_call") {
      const runs = call.pending.get(delegationId) ?? [];
      runs.push(this.runTool(call, inner.item));
      call.pending.set(delegationId, runs);
      return;
    }
    if (inner.type === "response.completed" || inner.type === "response.incomplete" || inner.type === "response.failed") {
      const runs = call.pending.get(delegationId) ?? [];
      call.pending.delete(delegationId);
      if (runs.length === 0) return;
      await Promise.all(runs);
      await call.send({ type: "response.create" });
    }
  }

  private async runTool(call: LiveCall, item: { call_id?: unknown; name?: unknown; arguments?: unknown }): Promise<void> {
    const name = typeof item.name === "string" ? item.name.slice(0, 40) : "unknown";
    let output: string;
    if (name === "endCall") {
      output = "Ending the call.";
      this.hangUpLater(call.sessionId);
    } else {
      output = await this.tap({ channel: "phone", type: `tool ${name}` }, () =>
        runVoiceTool(item.name, item.arguments, call.caller, call.sessionId)
      ).catch(() => "The tool failed: say you cannot reach the browser right now.");
    }
    await call.send({
      type: "response.item.create",
      item: { type: "function_call_output", call_id: String(item.call_id ?? ""), output: oneLine(output) },
    });
  }

  private async finish(call: LiveCall, reason: string): Promise<void> {
    if (call.finished) return;
    call.finished = true;
    this.endStandby(call);
    this.calls.delete(call.sessionId);
    try {
      call.socket.close();
    } catch {
      // already closed
    }
    await call.caller.onCallEvent?.({
      type: "end-of-call-report",
      vapiCallId: call.sessionId,
      endedReason: reason,
      transcript: call.transcript(),
      usage: liveCallUsage(call.billedSeconds, call.standbySeconds),
    });
  }

  /** Steers the live voice: it says this in its own words, now. */
  async speak(sessionId: string, content: string): Promise<void> {
    const call = this.calls.get(sessionId);
    if (!call) throw new Error("No live OpenAI session for this call");
    await call.send({
      type: "session.instructions.append",
      delegation_id: null,
      content: content.length > MAX_APPEND_CHARS ? `${content.slice(0, MAX_APPEND_CHARS)}...` : content,
    });
  }

  async endCall(sessionId: string, sayFirst?: string): Promise<void> {
    if (!sayFirst) {
      await this.post(`/live/sessions/${sessionId}/hangup`);
      return;
    }
    await this.speak(sessionId, `Say exactly this, then stop: "${sayFirst}"`);
    this.hangUpLater(sessionId);
  }

  canCall(): boolean {
    return Boolean(this.config.apiKey && this.config.trunk?.url && this.config.trunk.callerNumber);
  }

  /**
   * Dials out through the SIP trunk. A call-back carries callback_goal and callback_answer and no
   * greeting: the voice waits for the person, then gives the answer. Voicemail has no detector in
   * the Live API; the prompt leaves VOICEMAIL_MESSAGE and hangs up, and the answer is already on
   * Telegram.
   */
  async placeOutboundCall(req: VoicePlaceCall): Promise<OutboundCallResult> {
    if (!this.canCall()) return { placed: false, error: "OpenAI Live outbound calling is not configured" };
    const trunk = this.config.trunk!;
    try {
      const caller = await this.callerOf({ number: req.number });
      if (caller.kind !== "user") return { placed: false, error: "This number reaches no account" };
      const res = await this.post("/live/sessions", {
        session: this.sessionConfig(callbackInput(req)),
        transport: {
          type: "sip",
          destination: req.number,
          trunk: {
            provider_url: trunk.url,
            ...(trunk.username ? { auth: { type: "digest", username: trunk.username, password: trunk.password ?? "" } } : {}),
            caller_number: trunk.callerNumber,
          },
        },
      });
      const data = (await res.json()) as { session?: { id?: unknown } };
      const sessionId = typeof data.session?.id === "string" ? data.session.id : "";
      if (!sessionId) return { placed: false, error: "OpenAI returned no session id" };
      await this.attach(sessionId, caller, "outbound");
      return { placed: true, vapiCallId: sessionId };
    } catch (err) {
      return { placed: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
