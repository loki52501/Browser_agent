import type { Store } from "../model/store/Store";
import type { CallRecord, CallUsage, LinkChannel, TaskEvent, TerminalTaskStatus } from "../model/types";
import { NOOP_TELEMETRY, type Telemetry } from "../monitor/Telemetry";
import type { Runner } from "./Runner";

/** Inbound Vapi call lifecycle event forwarded into `PhoneCallCoordinator`. */
export interface PhoneCallEvent {
  kind: "status-update" | "end-of-call-report";
  callId: string;
  status?: string;
  controlUrl?: string;
  endedReason?: string;
  transcript?: string;
  startedAt?: string;
  endedAt?: string;
  /** Talking and standby seconds the provider reported, kept on the calls row. */
  usage?: CallUsage;
}

/** Control payload posted to Vapi's per-call `controlUrl`. */
export type VapiControlPayload =
  | {
      type: "add-message";
      message: { role: "system"; content: string };
      triggerResponseEnabled: boolean;
    }
  | {
      type: "end-call";
    };

/**
 * What the coordinator needs from the voice provider: a system message spoken into a live call.
 * Structural, so runner/ never imports channels/; every `VoiceProvider` satisfies it.
 */
export interface LiveCallVoice {
  speak(controlUrl: string, content: string): Promise<void>;
}

/** Dependencies injected into `PhoneCallCoordinator`. */
export interface PhoneCallCoordinatorDeps {
  store: Store;
  runner: Runner;
  /** The voice provider that reaches live calls. Without it, Vapi control messages through `postControl`. */
  voice?: LiveCallVoice;
  postControl?: (controlUrl: string, payload: VapiControlPayload) => Promise<void>;
  now?: () => Date;
  /** Optional threshold override in milliseconds (used mainly by tests). */
  thresholdMs?: number;
  /** False when no Telegram bot is set up: nothing is then queued for Telegram. */
  telegramConfigured?: () => boolean | Promise<boolean>;
  /** What is spoken into a live call is a `channel.out`; each call is a `call` span. */
  telemetry?: Telemetry;
}

interface TrackedCall {
  callId: string;
  controlUrl: string | null;
  status: string;
  taskId: string | null;
  conversationId: string | null;
  ended: boolean;
  /** The call-back promise was already spoken on this call (it is said once per call). */
  callbackPromised: boolean;
  /** Threshold timers per task: several requests on one call are queued and answered in order. */
  timers: Map<string, ReturnType<typeof setTimeout>>;
}

const TERMINAL_TASK_STATUSES = new Set<string>([
  "done",
  "unconfirmed",
  "could_not",
  "failed",
  "cancelled",
]);

const CALLBACK_NOTICE_PROMPT =
  "This is taking a little longer. Tell the caller you will call them back with the answer when it is ready, and ask whether they have any other questions. Do not end the call: if they ask for something else, call start_task with it and new_request true (requests are answered in the order they were asked); if they have nothing else, say goodbye and end the call. If an answer arrives while they are still on the line, a system message will give it to you.";

async function defaultPostControl(
  controlUrl: string,
  payload: VapiControlPayload
): Promise<void> {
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
 * A result as it should be heard: without the checker's "Unconfirmed:" label, its
 * "(Not confirmed: ...)" note or markdown. The full text still goes to Telegram.
 */
export function speakableSummary(summary: string): string {
  return summary
    .replace(/^\s*Unconfirmed:\s*/i, "")
    .replace(/[\s\S]*/, dropFinalNotConfirmedNote)
    .replace(/\*\*|__|`/g, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .trim();
}

/** Removes the checker's "(Not confirmed: ...)" note only when it closes the summary. */
function dropFinalNotConfirmedNote(text: string): string {
  const start = text.lastIndexOf("(Not confirmed:");
  if (start < 0) return text;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")" && --depth === 0) {
      return text.slice(i + 1).trim() === "" ? text.slice(0, start).trimEnd() : text;
    }
  }
  return text;
}

function formatFinishedSpeech(
  event: Extract<TaskEvent, { type: "task-finished" }>
): string {
  const prefix =
    event.status === "done" || event.status === "unconfirmed"
      ? "The answer is ready."
      : event.status === "cancelled"
        ? "The request was cancelled."
        : "The request could not be completed.";
  return `${prefix} Tell the caller in plain, natural words, without reading out labels or caveats (if several people are on the call, address the person or people who asked, by name): ${speakableSummary(event.summary)}`;
}

/** Spoken on a call-back when a site needs the owner to pass a security check. */
export function handoffCallbackText(sentTo: LinkChannel = "telegram"): string {
  return `Hi, it's your personal agent. A website needs you to pass a quick security check before I can finish your request. I've sent the Verification Portal link to your ${linkPlace(sentTo)}: open it, solve the check, then tap Resume or tell me you're done.`;
}
export const HANDOFF_CALLBACK_TEXT = handoffCallbackText("telegram");

/** Where a link went, as spoken. Links themselves are never spoken. */
function linkPlace(sentTo: LinkChannel | undefined): string {
  return sentTo === "email" ? "email" : "Telegram";
}

function formatApprovalSpeech(
  event: Extract<TaskEvent, { type: "approval-requested" }>
): string {
  const place = linkPlace(event.linksSentTo);
  if (event.level === "one_tap") {
    return event.linksSentTo === "email"
      ? `Approval needed: ${event.summary}. An approval link was sent to the caller's email. Ask the caller to say approve or cancel; never read the link.`
      : `Approval needed: ${event.summary}. An approval link was sent to Telegram. Ask the caller to approve on Telegram or say approve or cancel.`;
  }
  return `Security approval needed: ${event.summary}. Tell the caller "I sent the approval link to your ${place}"; never read the link.`;
}

function isTerminalStatus(status: string): status is TerminalTaskStatus {
  return TERMINAL_TASK_STATUSES.has(status);
}

/**
 * Coordinates live Vapi phone calls, call-back promise timers (the call stays open),
 * end-of-call transcript persistence, and outbound `callback` outbox enqueueing.
 */
export class PhoneCallCoordinator {
  private readonly store: Store;
  private readonly voice: LiveCallVoice;
  private readonly now: () => Date;
  private readonly thresholdMs?: number;
  private readonly telegramConfigured?: () => boolean | Promise<boolean>;
  private readonly telemetry: Telemetry;

  private readonly calls = new Map<string, TrackedCall>();
  private readonly taskToCallId = new Map<string, string>();
  private readonly unsubscribe: () => void;
  private workQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: PhoneCallCoordinatorDeps) {
    this.store = deps.store;
    const postControl = deps.postControl ?? defaultPostControl;
    this.voice = deps.voice ?? {
      speak: (controlUrl, content) =>
        postControl(controlUrl, { type: "add-message", message: { role: "system", content }, triggerResponseEnabled: true }),
    };
    this.now = deps.now ?? (() => new Date());
    this.thresholdMs = deps.thresholdMs;
    this.telegramConfigured = deps.telegramConfigured;
    this.telemetry = deps.telemetry ?? NOOP_TELEMETRY;
    this.unsubscribe = deps.runner.onEvent((event) => {
      void this.enqueueWork(() => this.handleRunnerEvent(event));
    });
  }

  /**
   * Handles a Vapi `status-update` or `end-of-call-report` event.
   * Dropped calls never cancel any running task.
   */
  async handleCallEvent(ev: PhoneCallEvent): Promise<void> {
    await this.enqueueWork(async () => {
      const existing = await this.store.calls.getByVapiCallId(ev.callId);
      const tracked = this.getOrCreateTracked(ev.callId, existing);

      if (ev.kind === "status-update") {
        const nextStatus = ev.status ?? existing?.status ?? "in-progress";
        if (ev.controlUrl !== undefined) {
          tracked.controlUrl = ev.controlUrl;
        }
        tracked.status = nextStatus;
        if (nextStatus === "ended") {
          tracked.ended = true;
          this.clearCallTimer(tracked);
        }

        await this.store.calls.upsertCall({
          vapiCallId: ev.callId,
          direction: existing?.direction ?? "inbound",
          status: nextStatus,
          ...(ev.controlUrl !== undefined ? { controlUrl: ev.controlUrl } : {}),
          ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}),
        });
        return;
      }

      // end-of-call-report: clear timer, persist reason/transcript, never cancel task.
      tracked.ended = true;
      tracked.status = "ended";
      this.clearCallTimer(tracked);

      if (!existing) {
        await this.store.calls.upsertCall({
          vapiCallId: ev.callId,
          direction: "inbound",
          status: "ended",
          ...(tracked.conversationId
            ? { conversationId: tracked.conversationId }
            : {}),
          ...(tracked.taskId ? { taskId: tracked.taskId } : {}),
          ...(tracked.controlUrl ? { controlUrl: tracked.controlUrl } : {}),
          ...(ev.startedAt !== undefined ? { startedAt: ev.startedAt } : {}),
        });
      }

      const ended = await this.store.calls.updateEndReport(
        ev.callId,
        ev.endedAt ?? this.now(),
        ev.endedReason ?? "ended",
        ev.transcript ?? ""
      );
      if (ev.usage) await this.store.calls.recordUsage(ev.callId, ev.usage);
      const endedAt = Date.parse(ended?.endedAt ?? ev.endedAt ?? this.now().toISOString());
      this.telemetry.record({
        kind: "call",
        name: ended?.direction ?? existing?.direction ?? "inbound",
        traceId: tracked.taskId ?? `call:${ev.callId}`,
        agent: "system",
        ref: ended ? { table: "calls", id: ended.id } : null,
        startedAt: Math.min(endedAt, Date.parse(ended?.startedAt ?? existing?.startedAt ?? new Date(endedAt).toISOString())),
        endedAt,
        attrs: {
          callId: ev.callId,
          answered: tracked.callbackPromised ? "callback" : "live",
          endedReason: ev.endedReason ?? "ended",
        },
      });
    });
  }

  /**
   * Links a running task and conversation to a Vapi call and starts the
   * callback threshold timer (`settings.phoneCallbackThresholdSeconds * 1000`).
   */
  async attachTaskToCall(
    taskId: string,
    callId: string,
    conversationId: string
  ): Promise<void> {
    await this.enqueueWork(async () => {
      const existing = await this.store.calls.getByVapiCallId(callId);
      const saved = await this.store.calls.upsertCall({
        vapiCallId: callId,
        conversationId,
        taskId,
        direction: existing?.direction ?? "inbound",
        status: existing?.status ?? "in-progress",
      });

      const tracked = this.getOrCreateTracked(callId, saved);
      tracked.taskId = taskId;
      tracked.conversationId = conversationId;
      if (!tracked.controlUrl && saved.controlUrl) {
        tracked.controlUrl = saved.controlUrl;
      }
      this.taskToCallId.set(taskId, callId);
      this.clearTaskTimer(tracked, taskId);

      // A queued request's wait starts when it starts running (task-started), not now.
      if ((await this.store.tasks.get(taskId))?.status === "queued") return;
      await this.armThresholdTimer(tracked, taskId);
    });
  }

  /** Starts the call-back promise timer for one request on a live call. */
  private async armThresholdTimer(tracked: TrackedCall, taskId: string): Promise<void> {
    if (this.disposed || tracked.ended || tracked.callbackPromised) return;
    const settings = await this.store.settings.get();
    const delayMs =
      this.thresholdMs ?? Math.max(1, settings.phoneCallbackThresholdSeconds * 1000);
    const callId = tracked.callId;
    const timer = setTimeout(() => {
      tracked.timers.delete(taskId);
      void this.enqueueWork(() => this.handleThresholdTimeout(callId, taskId));
    }, delayMs);
    timer.unref?.();
    tracked.timers.set(taskId, timer);
  }

  /** Returns the `controlUrl` of the currently live call, if any. */
  getActiveControlUrl(): string | undefined {
    let activeUrl: string | undefined;
    for (const tracked of this.calls.values()) {
      if (!tracked.ended && tracked.controlUrl) {
        activeUrl = tracked.controlUrl;
      }
    }
    return activeUrl;
  }

  /** Awaits all queued call and runner event processing. */
  async waitForPending(): Promise<void> {
    await this.workQueue;
  }

  /** Stops all active threshold timers and unsubscribes from runner events. */
  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    for (const tracked of this.calls.values()) {
      this.clearCallTimer(tracked);
    }
  }

  private enqueueWork(fn: () => Promise<void>): Promise<void> {
    const next = this.workQueue.then(fn, fn);
    this.workQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private getOrCreateTracked(
    callId: string,
    record: CallRecord | null
  ): TrackedCall {
    const existing = this.calls.get(callId);
    if (existing) {
      if (!existing.controlUrl && record?.controlUrl) {
        existing.controlUrl = record.controlUrl;
      }
      if (!existing.taskId && record?.taskId) {
        existing.taskId = record.taskId;
        this.taskToCallId.set(record.taskId, callId);
      }
      if (!existing.conversationId && record?.conversationId) {
        existing.conversationId = record.conversationId;
      }
      if (record?.endedAt !== null && record?.endedAt !== undefined) {
        existing.ended = true;
      }
      return existing;
    }

    const created: TrackedCall = {
      callId,
      controlUrl: record?.controlUrl ?? null,
      status: record?.status ?? "in-progress",
      taskId: record?.taskId ?? null,
      conversationId: record?.conversationId ?? null,
      ended: Boolean(record?.endedAt) || record?.status === "ended",
      // Said once per call, across restarts too.
      callbackPromised: record?.status === "callback-promised",
      timers: new Map(),
    };
    this.calls.set(callId, created);
    if (created.taskId) {
      this.taskToCallId.set(created.taskId, callId);
    }
    return created;
  }

  private clearCallTimer(tracked: TrackedCall): void {
    for (const t of tracked.timers.values()) clearTimeout(t);
    tracked.timers.clear();
  }

  private clearTaskTimer(tracked: TrackedCall, taskId: string): void {
    const t = tracked.timers.get(taskId);
    if (t !== undefined) clearTimeout(t);
    tracked.timers.delete(taskId);
  }

  private async handleThresholdTimeout(
    callId: string,
    taskId: string
  ): Promise<void> {
    if (this.disposed) return;
    const tracked = this.calls.get(callId);
    if (!tracked || tracked.ended || tracked.callbackPromised) {
      return;
    }

    const task = await this.store.tasks.get(taskId);
    if (!task || isTerminalStatus(task.status)) {
      return;
    }

    // The call stays open: the caller is promised a call-back and may ask other things, which
    // reach the running task as extra requests. The answer is spoken live if they are still on
    // the line when it is ready, otherwise it comes as a call-back. Said once per call.
    tracked.callbackPromised = true;
    this.clearCallTimer(tracked);

    const dbCall = await this.store.calls.getByVapiCallId(callId);
    const controlUrl = tracked.controlUrl ?? dbCall?.controlUrl ?? null;

    if (controlUrl) {
      try {
        await this.speak(taskId, "callback_notice", controlUrl, CALLBACK_NOTICE_PROMPT);
      } catch {
        // Call may already have closed; callback enqueue on task finish still proceeds.
        tracked.ended = true;
      }
    }

    await this.store.calls.upsertCall({
      vapiCallId: callId,
      direction: dbCall?.direction ?? "inbound",
      status: "callback-promised",
    });
  }

  /** A line spoken into a live call, as a `channel.out` on the phone in the task's trace. */
  private speak(taskId: string, kind: string, controlUrl: string, content: string): Promise<void> {
    return this.telemetry.span(
      { kind: "channel.out", name: "phone", traceId: taskId, agent: "system", attrs: { channel: "phone", kind, live: true, final: kind === "answer" } },
      () => this.voice.speak(controlUrl, content)
    );
  }

  private async handleRunnerEvent(event: TaskEvent): Promise<void> {
    if (this.disposed || !("channel" in event) || event.channel !== "phone") {
      return;
    }

    switch (event.type) {
      case "task-started": {
        // A queued request on a call has just begun: its wait counts from now.
        const callId = this.taskToCallId.get(event.taskId);
        const tracked = callId ? this.calls.get(callId) : undefined;
        if (tracked && !tracked.timers.has(event.taskId)) {
          await this.armThresholdTimer(tracked, event.taskId);
        }
        return;
      }
      case "task-finished":
        await this.handlePhoneTaskFinished(event);
        return;
      case "question-asked":
        await this.handlePhoneQuestionAsked(event);
        return;
      case "approval-requested":
        await this.handlePhoneApprovalRequested(event);
        return;
      case "handoff-requested":
        await this.handlePhoneHandoffRequested(event);
        return;
      default:
        return;
    }
  }

  private async resolveLiveCallForTask(taskId: string): Promise<{
    tracked: TrackedCall | null;
    controlUrl: string | null;
    conversationId: string | null;
    isLive: boolean;
  }> {
    const callId = this.taskToCallId.get(taskId);
    const dbCall = callId ? await this.store.calls.getByVapiCallId(callId) : null;
    const tracked = callId ? this.getOrCreateTracked(callId, dbCall) : null;
    const controlUrl = tracked?.controlUrl ?? dbCall?.controlUrl ?? null;
    const conversationId =
      tracked?.conversationId ??
      dbCall?.conversationId ??
      (await this.store.tasks.get(taskId))?.conversationId ??
      null;
    const isLive =
      tracked !== null &&
      !tracked.ended &&
      Boolean(controlUrl);

    return { tracked, controlUrl, conversationId, isLive };
  }

  private async markPendingPhoneOutboxSent(
    taskId: string,
    kinds: readonly string[]
  ): Promise<void> {
    const rows = await this.store.outbox.listByTask(taskId);
    const kindSet = new Set(kinds);
    const now = this.now();
    for (const row of rows) {
      if (
        row.channel === "phone" &&
        row.status === "pending" &&
        kindSet.has(row.kind)
      ) {
        await this.store.outbox.markSent(row.id, now);
      }
    }
  }

  /**
   * Queues a call-back. A call-back can land on voicemail, whose message points the owner to
   * Telegram, so `telegramCopy` is sent there up front (not as a fallback, which would only
   * fire when the call cannot be placed at all, and would duplicate the copy). Pass null when
   * Telegram already has what the owner needs (a hand-off's portal link).
   */
  private async enqueuePhoneCallback(
    taskId: string,
    conversationId: string | null,
    payload: Record<string, unknown>,
    telegramCopy: string | null
  ): Promise<void> {
    await this.store.outbox.enqueue({
      taskId,
      conversationId,
      channel: "phone",
      kind: "callback",
      maxAttempts: 2,
      payload: { ...payload, taskId },
      nextAttemptAt: this.now(),
    });
    if (telegramCopy && (await this.telegramConfigured?.()) !== false) {
      await this.store.outbox.enqueue({
        taskId,
        conversationId,
        channel: "telegram",
        kind: "text",
        payload: { text: telegramCopy },
        nextAttemptAt: this.now(),
      });
    }
  }

  private async handlePhoneTaskFinished(
    event: Extract<TaskEvent, { type: "task-finished" }>
  ): Promise<void> {
    const { tracked, controlUrl, conversationId, isLive } =
      await this.resolveLiveCallForTask(event.taskId);
    if (tracked) {
      this.clearTaskTimer(tracked, event.taskId);
    }

    await this.markPendingPhoneOutboxSent(event.taskId, ["text"]);

    if (isLive && controlUrl) {
      try {
        await this.speak(event.taskId, "answer", controlUrl, formatFinishedSpeech(event));
        return;
      } catch {
        if (tracked) {
          tracked.ended = true;
        }
      }
    }

    // The full answer, caveats included, goes to Telegram in writing. The goal travels with the
    // answer so a live voice can say what the call-back is about before it gives the answer.
    const goal = (await this.store.tasks.get(event.taskId))?.goal;
    await this.enqueuePhoneCallback(
      event.taskId,
      conversationId,
      { text: speakableSummary(event.summary), status: event.status, ...(goal ? { goal } : {}) },
      event.summary
    );
  }

  private async handlePhoneQuestionAsked(
    event: Extract<TaskEvent, { type: "question-asked" }>
  ): Promise<void> {
    const { tracked, controlUrl, conversationId, isLive } =
      await this.resolveLiveCallForTask(event.taskId);

    await this.markPendingPhoneOutboxSent(event.taskId, ["question"]);

    if (isLive && controlUrl) {
      try {
        await this.speak(event.taskId, "question", controlUrl, `Ask the caller concisely: ${event.question}`);
        return;
      } catch {
        if (tracked) {
          tracked.ended = true;
        }
      }
    }

    await this.enqueuePhoneCallback(
      event.taskId,
      conversationId,
      { text: event.question, kind: "question" },
      event.question
    );
  }

  private async handlePhoneApprovalRequested(
    event: Extract<TaskEvent, { type: "approval-requested" }>
  ): Promise<void> {
    const { tracked, controlUrl, isLive } =
      await this.resolveLiveCallForTask(event.taskId);

    await this.markPendingPhoneOutboxSent(event.taskId, ["approval_request"]);

    if (isLive && controlUrl) {
      try {
        await this.speak(event.taskId, "approval_request", controlUrl, formatApprovalSpeech(event));
      } catch {
        if (tracked) {
          tracked.ended = true;
        }
      }
    }
  }

  private async handlePhoneHandoffRequested(
    event: Extract<TaskEvent, { type: "handoff-requested" }>
  ): Promise<void> {
    const { tracked, controlUrl, conversationId, isLive } =
      await this.resolveLiveCallForTask(event.taskId);

    await this.markPendingPhoneOutboxSent(event.taskId, ["handoff_request"]);

    if (isLive && controlUrl) {
      try {
        await this.speak(event.taskId, "handoff_request", controlUrl, `A website needs the caller to pass a security check (${event.reason}). Tell them right away, even if you are in the middle of something else, and say "I sent the link to your ${linkPlace(event.linksSentTo)}"; never read the link. They open it, solve the check, then tap Resume or tell you they're done (then call decide with approve).`);
        return;
      } catch {
        if (tracked) {
          tracked.ended = true;
        }
      }
    }

    // Nobody is on the line: call the task's user back, or the check expires unseen.
    // The runner has already sent the portal link to Telegram or email.
    await this.enqueuePhoneCallback(
      event.taskId,
      conversationId,
      { text: handoffCallbackText(event.linksSentTo), kind: "handoff" },
      null
    );
  }
}
