import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VapiVoiceProvider, VAPI_SYSTEM_PROMPT, VOICEMAIL_MESSAGE } from "../src/channels/vapi";
import {
  liveCallUsage,
  numberFromSipHeaders,
  OpenAiLiveVoiceProvider,
  verifyOpenAiWebhook,
  type LiveSocket,
} from "../src/channels/voice/openaiLive";
import { DUPLEX_RULES, voiceSystemPrompt } from "../src/channels/voice/prompt";
import { createVoiceSender } from "../src/channels/voice/sender";
import {
  effectiveVoiceProvider,
  syncVapiAssistant,
  vapiAssistantPatch,
} from "../src/channels/voice/vapiAssistant";
import type { VoiceCaller, VoiceProvider } from "../src/channels/voice/VoiceProvider";
import type { TaskEvent } from "../src/model/types";
import { OutboxWorker } from "../src/runner/outbox";
import { PhoneCallCoordinator } from "../src/runner/phoneCalls";
import type { Runner, RunnerMessageInput } from "../src/runner/Runner";
import { FakeStore } from "./fakes/store";

const disposers: (() => void)[] = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
});

/** A runner that records what reaches it and lets the test emit its events. */
function fakeRunner(): { runner: Runner; submitted: RunnerMessageInput[]; emit(e: TaskEvent): void } {
  const listeners = new Set<(e: TaskEvent) => void>();
  const submitted: RunnerMessageInput[] = [];
  const runner: Runner = {
    submitMessage: async (msg: RunnerMessageInput) => {
      submitted.push(msg);
      return { action: "started_task", taskId: "t1", conversationId: "c1" } as never;
    },
    startTask: vi.fn(),
    replayLastSkill: vi.fn(),
    cancelActive: vi.fn().mockResolvedValue(true),
    answerQuestion: vi.fn(),
    resolveOneTapApproval: vi.fn().mockResolvedValue(true),
    resolveHandoff: vi.fn().mockResolvedValue(true),
    status: vi.fn().mockResolvedValue({ status: "idle", queuedCount: 0 }),
    resumePending: vi.fn(),
    onEvent(cb: (e: TaskEvent) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    setCallControlUrl: vi.fn().mockResolvedValue(undefined),
  } as unknown as Runner;
  return { runner, submitted, emit: (e) => listeners.forEach((cb) => cb(e)) };
}

/** A VoiceProvider that records what it was asked to do. */
function fakeProvider(): VoiceProvider & { spoken: [string, string][]; placed: unknown[] } {
  const spoken: [string, string][] = [];
  const placed: unknown[] = [];
  return {
    name: "openai_live",
    spoken,
    placed,
    inbound: () => undefined,
    speak: async (ref, content) => void spoken.push([ref, content]),
    endCall: async () => undefined,
    canCall: () => true,
    placeOutboundCall: async (req) => {
      placed.push(req);
      return { placed: true, vapiCallId: "out-1" };
    },
  };
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe("VoiceProvider interface", () => {
  it("lets the coordinator speak into a live call and the outbox call back, through any provider", async () => {
    const store = new FakeStore();
    const { runner, emit } = fakeRunner();
    const voice = fakeProvider();
    const coordinator = new PhoneCallCoordinator({ store, runner, voice, thresholdMs: 60_000 });
    disposers.push(() => coordinator.dispose());

    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    const live = await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "weather in Edison", status: "running",
      checkpoint: { goal: "weather in Edison" } as never,
    });
    await coordinator.handleCallEvent({ kind: "status-update", callId: "live_1", status: "in-progress", controlUrl: "live_1" });
    await coordinator.attachTaskToCall(live.id, "live_1", conv.id);
    emit({ type: "task-finished", taskId: live.id, status: "done", summary: "Sunny, 21 C.", channel: "phone", at: Date.now() } as TaskEvent);
    await coordinator.waitForPending();
    expect(voice.spoken).toHaveLength(1);
    expect(voice.spoken[0][0]).toBe("live_1");
    expect(voice.spoken[0][1]).toContain("Sunny, 21 C.");

    // The caller hung up: the next answer is a call-back that carries the goal and the answer.
    await coordinator.handleCallEvent({ kind: "end-of-call-report", callId: "live_1", endedReason: "hangup" });
    const later = await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "cheapest flight to Austin", status: "running",
      checkpoint: { goal: "cheapest flight to Austin" } as never,
    });
    await coordinator.attachTaskToCall(later.id, "live_1", conv.id);
    emit({ type: "task-finished", taskId: later.id, status: "done", summary: "$129 on Friday.", channel: "phone", at: Date.now() } as TaskEvent);
    await coordinator.waitForPending();

    const outbox = new OutboxWorker({ store });
    outbox.registerSender(createVoiceSender(voice, { phoneOf: async () => "+15550001111" }));
    outbox.registerSender({ channel: "telegram", isConfigured: () => true, sendText: async () => undefined });
    await outbox.dispatchOnce();
    expect(voice.placed).toEqual([
      { number: "+15550001111", text: "$129 on Friday.", callback: { goal: "cheapest flight to Austin", answer: "$129 on Friday." } },
    ]);
  });
});

describe("vapi sync", () => {
  const base = { existingModel: { provider: "openai", model: "gpt-4o" }, webhookUrl: "https://x/vapi", webhookSecret: "s" };

  it("adds background voice filtering and keeps the turn-taking plans", () => {
    const patch = vapiAssistantPatch({ ...base, mode: "vapi" });
    expect(patch.backgroundSpeechDenoisingPlan).toEqual({ smartDenoisingPlan: { enabled: true } });
    expect(patch.stopSpeakingPlan).toEqual({ numWords: 0, voiceSeconds: 0.2, backoffSeconds: 1 });
    expect(patch.startSpeakingPlan).toMatchObject({ waitSeconds: 0.8 });
    // Vapi's API has no backchanneling field; none is invented (docs/plans/voice-duplex.md).
    expect(JSON.stringify(patch)).not.toMatch(/backchannel/i);
    const model = patch.model as { model: string; messages: { content: string }[] };
    expect(model.model).toBe("gpt-4o");
    expect(model.messages[0].content).toBe(VAPI_SYSTEM_PROMPT);
  });

  it("selects GPT-Live for vapi_live and keeps everything else", () => {
    const patch = vapiAssistantPatch({ ...base, mode: "vapi_live", liveModel: "gpt-live-1.1" });
    const model = patch.model as { provider: string; model: string; messages: { content: string }[]; tools: unknown[] };
    expect(model).toMatchObject({ provider: "openai", model: "gpt-live-1.1" });
    expect(model.tools).toHaveLength(10);
    expect(model.tools.map((t) => (t as { function?: { name: string } }).function?.name)).toContain("prepare_request");
    expect(model.messages[0].content).toBe(voiceSystemPrompt("vapi_live"));
    expect(patch.voice).toEqual({ provider: "openai", voiceId: "marin" });
    expect(patch.backgroundSpeechDenoisingPlan).toBeDefined();
  });

  it("syncs as vapi when Vapi refuses GPT-Live, and says so", async () => {
    const bodies: Record<string, any>[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ name: "A", model: base.existingModel }));
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return body.model.model.startsWith("gpt-live")
        ? new Response("{}", { status: 400 })
        : new Response(JSON.stringify({ name: "A" }));
    }) as typeof fetch;
    const log = vi.fn();
    const res = await syncVapiAssistant({ ...base, fetchFn, apiKey: "k", assistantId: "a", mode: "vapi_live", log });
    expect(res.mode).toBe("vapi");
    expect(bodies.map((b) => b.model.model)).toEqual(["gpt-live-1.1", "gpt-4o"]);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("provider fallback", () => {
  it("runs vapi_live as vapi, logged once, when the assistant does not run GPT-Live", async () => {
    const log = vi.fn();
    const probe = vi.fn().mockResolvedValue(false);
    expect(await effectiveVoiceProvider({ requested: "vapi_live", openaiConfigured: true, assistantRunsLive: probe, log })).toBe("vapi");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("running as vapi");

    expect(await effectiveVoiceProvider({ requested: "vapi_live", openaiConfigured: true, assistantRunsLive: async () => true, log })).toBe("vapi_live");
    expect(await effectiveVoiceProvider({ requested: "vapi", openaiConfigured: false, assistantRunsLive: probe, log })).toBe("vapi");
    expect(probe).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("speaks to GPT-Live on Vapi with append-context, which its live control takes instead of add-message", async () => {
    const posted: unknown[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    }) as typeof fetch;
    await new VapiVoiceProvider({ fetchFn }, "vapi_live").speak("https://control", "Tell them it is ready.");
    await new VapiVoiceProvider({ fetchFn }, "vapi").speak("https://control", "Tell them it is ready.");
    expect(posted).toEqual([
      { type: "append-context", kind: "instructions", content: "Tell them it is ready." },
      { type: "add-message", message: { role: "system", content: "Tell them it is ready." }, triggerResponseEnabled: true },
    ]);
  });
});

describe("duplex prompt", () => {
  it("carries the call-back, group-mode, interruption and approval rules on both live providers only", () => {
    for (const name of ["vapi_live", "openai_live"] as const) {
      const prompt = voiceSystemPrompt(name);
      for (const rule of DUPLEX_RULES) expect(prompt).toContain(rule);
    }
    const rules = DUPLEX_RULES.join(" ");
    expect(rules).toContain("callback_goal and callback_answer");
    expect(rules).toContain("Never open with 'what should I do?'");
    expect(rules).toContain("give callback_answer in full before anything else");
    expect(rules).toMatch(/Group mode: speak only when someone addresses you as 'agent'/);
    expect(rules).toMatch(/no backchannel sounds at all/);
    expect(rules).toMatch(/Short acknowledgements \('ok', 'yeah'/);
    expect(rules).toContain("read the exact summary");
    expect(rules).toContain(VOICEMAIL_MESSAGE);
    expect(voiceSystemPrompt("vapi_live")).toContain("{{ callback_answer }}");
    expect(VAPI_SYSTEM_PROMPT).not.toContain("Backchannel policy");
  });
});

// ---------------------------------------------------------------- openai_live

const SECRET = `whsec_${Buffer.from("test-secret-key-0123456789").toString("base64")}`;
const NOW = 1_800_000_000_000;

function signed(body: object, id = "wh_1"): { raw: string; headers: { id: string; timestamp: string; signature: string } } {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(NOW / 1000));
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  const sig = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest("base64");
  return { raw, headers: { id, timestamp, signature: `v1,${sig}` } };
}

class FakeSocket implements LiveSocket {
  sent: Record<string, any>[] = [];
  private listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.fire("close", {});
  }
  addEventListener(type: string, fn: (e: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    if (type === "open") queueMicrotask(() => fn({}));
  }
  fire(type: string, e: { data?: unknown }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  event(ev: Record<string, unknown>): void {
    this.fire("message", { data: JSON.stringify(ev) });
  }
}

function openaiHarness(caller: VoiceCaller) {
  const requests: { url: string; body: any }[] = [];
  const sockets: { url: string; socket: FakeSocket }[] = [];
  let clock = NOW;
  const provider = new OpenAiLiveVoiceProvider({
    apiKey: "sk-test",
    webhookSecret: SECRET,
    model: "gpt-live-1.1",
    voice: "marin",
    delegateModel: "gpt-5.6-luna",
    trunk: { url: "sips:sip.example.com:5061", callerNumber: "+15550000000" },
    hangUpAfterMs: 1,
    now: () => clock,
    fetchFn: (async (url: string, init?: RequestInit) => {
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(url.endsWith("/live/sessions") ? JSON.stringify({ session: { id: "live_out" }, transport: { type: "sip" } }) : "", { status: 200 });
    }) as typeof fetch,
    connect: (url) => {
      const socket = new FakeSocket();
      sockets.push({ url, socket });
      return socket;
    },
  });
  const callerOf = vi.fn().mockResolvedValue(caller);
  provider.inbound({ callerOf });
  return { provider, requests, sockets, callerOf, tick: (ms: number) => (clock += ms) };
}

const incoming = (sessionId: string, from: string) => ({
  object: "event",
  id: "evt_1",
  type: "live.transport.incoming",
  created_at: 1750287018,
  data: { type: "sip", session_id: sessionId, sip_headers: [{ name: "From", value: `"Asha" <sip:${from}@sip.example.com>;tag=1` }] },
});

describe("openai_live", () => {
  it("verifies webhook signatures and refuses a bad or stale one", () => {
    const { raw, headers } = signed({ a: 1 });
    expect(verifyOpenAiWebhook(SECRET, headers, raw, NOW)).toBe(true);
    expect(verifyOpenAiWebhook(SECRET, headers, `${raw} `, NOW)).toBe(false);
    expect(verifyOpenAiWebhook(SECRET, headers, raw, NOW + 6 * 60_000)).toBe(false);
    expect(verifyOpenAiWebhook(SECRET, { ...headers, signature: "v1,AAAA" }, raw, NOW)).toBe(false);
    expect(numberFromSipHeaders([{ name: "From", value: "<sip:+14155550123@x>;tag=9" }])).toBe("+14155550123");
  });

  it("accepts a known caller and routes the voice model's tool calls to the same handlers", async () => {
    const { runner, submitted } = fakeRunner();
    const events: unknown[] = [];
    const h = openaiHarness({ kind: "user", runner, onCallEvent: (e) => void events.push(e) });
    const bad = signed(incoming("live_1", "+14155550123"));
    expect((await h.provider.handleWebhook(bad.raw, { ...bad.headers, signature: "v1,AAAA" })).status).toBe(400);
    expect(h.requests).toHaveLength(0);

    const { raw, headers } = signed(incoming("live_1", "+14155550123"));
    expect((await h.provider.handleWebhook(raw, headers)).status).toBe(200);
    // A repeated delivery is answered once.
    await h.provider.handleWebhook(raw, headers);
    expect(h.callerOf).toHaveBeenCalledTimes(1);
    expect(h.callerOf).toHaveBeenCalledWith({ id: "live_1", number: "+14155550123" });

    expect(h.requests[0].url).toBe("https://api.openai.com/v1/live/sessions/live_1/accept");
    const session = h.requests[0].body.session;
    expect(session).toMatchObject({ type: "live", model: "gpt-live-1.1", audio: { output: { voice: "marin" } } });
    expect(session.delegation.type).toBe("responses");
    const toolNames = session.delegation.responses.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toEqual(["get_context", "remember", "prepare_request", "start_task", "run_again", "decide", "task_status", "invite_user", "stop_task", "endCall"]);
    // Only the voice tools: no browser or web tool for the voice model.
    expect(session.delegation.responses.tools.every((t: { type: string }) => t.type === "function")).toBe(true);
    expect(h.sockets[0].url).toBe("wss://api.openai.com/v1/live/sessions/live_1/attach");
    expect(events[0]).toEqual({ type: "status-update", vapiCallId: "live_1", status: "in-progress", controlUrl: "live_1" });

    const socket = h.sockets[0].socket;
    const call = { type: "function_call", call_id: "call_9", name: "start_task", arguments: JSON.stringify({ goal: "weather in Edison" }) };
    socket.event({ type: "response.event", event_id: "e1", delegation_id: "d1", event: { type: "response.output_item.done", item: call } });
    socket.event({ type: "response.event", event_id: "e1", delegation_id: "d1", event: { type: "response.output_item.done", item: call } });
    socket.event({ type: "response.event", event_id: "e2", delegation_id: "d1", event: { type: "response.completed" } });
    await waitFor(() => socket.sent.some((m) => m.type === "response.create"));
    expect(submitted).toEqual([{ channel: "phone", callId: "live_1", text: "weather in Edison" }]);
    const output = socket.sent.find((m) => m.type === "response.item.create");
    expect(output?.item).toEqual({ type: "function_call_output", call_id: "call_9", output: "Started." });
    expect(socket.sent.map((m) => m.type)).toEqual(["response.item.create", "response.create"]);

    await h.provider.speak("live_1", "The answer is ready.");
    expect(socket.sent.at(-1)).toMatchObject({ type: "session.instructions.append", delegation_id: null, content: "The answer is ready." });
  });

  it("refuses an unknown number with a spoken message, then hangs up", async () => {
    const h = openaiHarness({ kind: "refused", reply: "no account", hangUpWith: "This number has no account." });
    const { raw, headers } = signed(incoming("live_2", "+19990000000"));
    await h.provider.handleWebhook(raw, headers);
    expect(h.requests[0].url).toContain("/live/sessions/live_2/accept");
    expect(h.requests[0].body.session.instructions).toContain("This number has no account.");
    expect(h.requests[0].body.session.delegation).toBeUndefined();
    expect(h.sockets).toHaveLength(0);
    await waitFor(() => h.requests.some((r) => r.url.endsWith("/live/sessions/live_2/hangup")));
  });

  it("places a call-back that carries the goal and answer and no greeting", async () => {
    const { runner } = fakeRunner();
    const h = openaiHarness({ kind: "user", runner });
    const res = await h.provider.placeOutboundCall({
      number: "+14155550123",
      text: "$129 on Friday.",
      callback: { goal: "cheapest flight to Austin", answer: "$129 on Friday." },
    });
    expect(res).toEqual({ placed: true, vapiCallId: "live_out" });
    const body = h.requests[0].body;
    expect(h.requests[0].url).toBe("https://api.openai.com/v1/live/sessions");
    expect(body.transport).toEqual({
      type: "sip",
      destination: "+14155550123",
      trunk: { provider_url: "sips:sip.example.com:5061", caller_number: "+15550000000" },
    });
    const context = JSON.stringify(body.session.input);
    expect(context).toContain("callback_goal: cheapest flight to Austin");
    expect(context).toContain("callback_answer: $129 on Friday.");
    expect(context).toContain("Wait for the person to speak first");
    expect(context).not.toContain("What should I do?");
    expect(h.sockets[0].url).toBe("wss://api.openai.com/v1/live/sessions/live_out/attach");
  });

  it("on voicemail: the answer is already on Telegram, the note is left and the call hangs up", async () => {
    const store = new FakeStore();
    const { runner, emit } = fakeRunner();
    const h = openaiHarness({ kind: "user", runner });
    const coordinator = new PhoneCallCoordinator({ store, runner, voice: h.provider, thresholdMs: 60_000, telegramConfigured: () => true });
    disposers.push(() => coordinator.dispose());
    const conv = await store.conversations.getOrCreateActive("phone", 12, new Date());
    const task = await store.tasks.create({
      conversationId: conv.id, channel: "phone", mode: "ai", goal: "cheapest flight", status: "running",
      checkpoint: { goal: "cheapest flight" } as never,
    });
    emit({ type: "task-finished", taskId: task.id, status: "done", summary: "$129 on Friday.", channel: "phone", at: Date.now() } as TaskEvent);
    await coordinator.waitForPending();

    const rows = await store.outbox.listByTask(task.id);
    expect(rows.filter((r) => r.channel === "telegram").map((r) => r.payload.text)).toEqual(["$129 on Friday."]);
    const outbox = new OutboxWorker({ store });
    outbox.registerSender(createVoiceSender(h.provider, { phoneOf: async () => "+14155550123" }));
    outbox.registerSender({ channel: "telegram", isConfigured: () => true, sendText: async () => undefined });
    await outbox.dispatchOnce();
    expect(JSON.stringify(h.requests[0].body.session.instructions)).toContain(VOICEMAIL_MESSAGE);

    // The voice hears a mailbox greeting, leaves the note and calls endCall.
    const socket = h.sockets[0].socket;
    socket.event({ type: "response.event", event_id: "v1", delegation_id: "d", event: { type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "endCall", arguments: "{}" } } });
    await waitFor(() => h.requests.some((r) => r.url.endsWith("/live/sessions/live_out/hangup")));
  });

  it("records active and standby seconds and their cost on the calls row", async () => {
    const store = new FakeStore();
    const { runner } = fakeRunner();
    const coordinator = new PhoneCallCoordinator({ store, runner, thresholdMs: 60_000 });
    disposers.push(() => coordinator.dispose());
    const h = openaiHarness({
      kind: "user",
      runner,
      onCallEvent: (e) =>
        coordinator.handleCallEvent(
          e.type === "status-update"
            ? { kind: "status-update", callId: e.vapiCallId, status: e.status, controlUrl: e.controlUrl }
            : { kind: "end-of-call-report", callId: e.vapiCallId, endedReason: e.endedReason, transcript: e.transcript, usage: e.usage }
        ),
    });
    const { raw, headers } = signed(incoming("live_3", "+14155550123"));
    await h.provider.handleWebhook(raw, headers);
    const socket = h.sockets[0].socket;
    socket.event({ type: "session.input_transcript.delta", event_id: "t1", delta: "What's the weather?" });
    socket.event({ type: "session.output_transcript.delta", event_id: "t2", delta: "Sunny." });
    socket.event({ type: "session.paused", event_id: "p1" });
    h.tick(30_000);
    socket.event({ type: "session.resumed", event_id: "r1" });
    socket.event({ type: "session.usage.updated", event_id: "u1", usage: { seconds: 80 } });
    socket.event({ type: "session.closed", event_id: "x1", reason: "remote_hangup", usage: { seconds: 90 } });
    let row = await store.calls.getByVapiCallId("live_3");
    for (let i = 0; i < 100 && row?.activeSeconds == null; i += 1) {
      await coordinator.waitForPending();
      row = await store.calls.getByVapiCallId("live_3");
    }
    expect(row).toMatchObject({
      voiceProvider: "openai_live",
      activeSeconds: 60,
      standbySeconds: 30,
      costUsd: 0.06,
      endedReason: "remote_hangup",
      transcript: "User: What's the weather?\nAI: Sunny.",
    });
    expect(liveCallUsage(60, 0).costUsd).toBe(0.05);
  });
});
