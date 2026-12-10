import type { UserId } from "../model/accounts";
import type { Store } from "../model/store/Store";
import type { ApprovalLevel, Channel, LinkChannel, OutboxRecord } from "../model/types";
import { NOOP_TELEMETRY, type Telemetry } from "../monitor/Telemetry";

/** An outbound text delivery: the user it is for, and optional metadata. */
export interface OutboxSendOptions {
  userId: UserId;
  taskId?: string;
  conversationId?: string;
  kind?: string;
  metadata?: Record<string, unknown>;
}

/** Payload for delivering an approval prompt through an outbox sender. */
export interface OutboxApprovalPrompt {
  userId: UserId;
  approvalId: string;
  taskId: string;
  level: ApprovalLevel;
  summary: string;
  approvalUrl?: string;
  linksSentTo?: LinkChannel;
}

/** Payload for delivering a human handoff portal link through an outbox sender. */
export interface OutboxHandoffPrompt {
  userId: UserId;
  handoffId: string;
  taskId: string;
  reason: string;
  portalUrl: string;
  linksSentTo?: LinkChannel;
}

/** Payload for placing an outbound callback phone call. */
export interface OutboxCallRequest {
  userId: UserId;
  text: string;
  /** On a call-back that brings an answer: the request and the answer, heard in full first. */
  callback?: { goal: string; answer: string };
  taskId?: string;
  conversationId?: string;
}

/** Result of attempting to place an outbound phone call. */
export interface OutboxCallResult {
  placed: boolean;
  vapiCallId?: string;
  error?: string;
}

/**
 * Structural sender interface matching `ChannelSender` without importing `src/channels/`,
 * keeping `src/runner/` decoupled from the channels layer.
 */
export interface OutboxSender {
  readonly channel: Channel;
  isConfigured(): boolean;
  sendText(text: string, opts: OutboxSendOptions): Promise<void>;
  sendApprovalRequest?(prompt: OutboxApprovalPrompt): Promise<void>;
  sendHandoffRequest?(prompt: OutboxHandoffPrompt): Promise<void>;
  placeOutboundCall?(req: OutboxCallRequest): Promise<OutboxCallResult>;
}

/** Configuration options for `OutboxWorker`. */
export interface OutboxWorkerOptions {
  /** Claims every user's pending rows. */
  store: Store;
  /**
   * The channels that reach a row's user, and that user's store for retries. Each sender
   * addresses the row's user (their linked chat, their verified phone, their live call).
   * Default: every channel, and `store`.
   */
  userOf?: (userId: UserId) => { channels: ReadonlySet<Channel> | "all"; store: Store } | Promise<{ channels: ReadonlySet<Channel> | "all"; store: Store }>;
  batchSize?: number;
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => Date;
  onError?: (err: unknown, row?: OutboxRecord) => void;
  /** Each delivery attempt is a `channel.out` span in its task's trace. */
  telemetry?: Telemetry;
}

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(
  payload: Record<string, unknown>,
  key: string
): string | undefined {
  const val = payload[key];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function linkChannelField(payload: Record<string, unknown>): LinkChannel | undefined {
  const val = payload.linksSentTo;
  return val === "telegram" || val === "email" ? val : undefined;
}

function extractText(payload: Record<string, unknown>): string {
  const text =
    stringField(payload, "text") ??
    stringField(payload, "question") ??
    stringField(payload, "message") ??
    stringField(payload, "summary");
  if (!text) {
    throw new Error("Outbox payload is missing text content");
  }
  return text;
}

function computeBackoffMs(
  attempts: number,
  baseBackoffMs: number,
  maxBackoffMs: number
): number {
  const exponent = Math.max(0, attempts);
  return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent);
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Transactional outbox worker that claims pending outbox rows, dispatches them
 * to registered channel senders, retries with exponential backoff, and handles
 * phone callback Telegram fallbacks across process restarts.
 */
export class OutboxWorker {
  private readonly store: Store;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly clock: () => Date;
  private readonly onError?: (err: unknown, row?: OutboxRecord) => void;
  private readonly telemetry: Telemetry;
  private readonly senders = new Map<Channel, OutboxSender>();
  private readonly userOf: NonNullable<OutboxWorkerOptions["userOf"]>;

  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflightDispatch: Promise<number> | null = null;

  constructor(opts: OutboxWorkerOptions) {
    this.store = opts.store;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.clock = opts.now ?? (() => new Date());
    this.onError = opts.onError;
    this.telemetry = opts.telemetry ?? NOOP_TELEMETRY;
    this.userOf = opts.userOf ?? (() => ({ channels: "all", store: this.store }));
  }

  /** Registers or replaces the outbound sender for a channel. */
  registerSender(sender: OutboxSender): void {
    this.senders.set(sender.channel, sender);
  }

  /** Starts the background polling loop if not already running. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNext(0);
  }

  /** Stops the polling loop and awaits any in-flight dispatch pass. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflightDispatch !== null) {
      await this.inflightDispatch;
    }
  }

  /** Claims pending outbox rows and dispatches them, returning the count marked sent. */
  async dispatchOnce(now?: Date): Promise<number> {
    const currentNow = now ?? this.clock();
    const rows = await this.store.outbox.claimPending(
      this.batchSize,
      currentNow
    );
    let sentCount = 0;

    for (const row of rows) {
      const ok = await this.dispatchRow(row, currentNow);
      if (ok) {
        sentCount += 1;
      }
    }

    return sentCount;
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runPollTick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async runPollTick(): Promise<void> {
    if (!this.running) {
      return;
    }
    const work = this.dispatchOnce();
    this.inflightDispatch = work;
    try {
      await work;
    } catch (err) {
      this.onError?.(err);
    } finally {
      if (this.inflightDispatch === work) {
        this.inflightDispatch = null;
      }
      if (this.running) {
        this.scheduleNext(this.pollIntervalMs);
      }
    }
  }

  private dispatchRow(row: OutboxRecord, now: Date): Promise<boolean> {
    // The answer itself carries the task's final status; a row with no task is its own trace.
    const attrs = {
      channel: row.channel,
      kind: row.kind,
      attempt: row.attempts + 1,
      queueMs: Math.max(0, now.getTime() - Date.parse(row.createdAt)),
      final: typeof row.payload.status === "string",
    };
    return this.telemetry.forUser(row.userId).span(
      { kind: "channel.out", name: row.channel, traceId: row.taskId ?? row.id, agent: "system", ref: { table: "outbox", id: row.id }, attrs },
      async (span) => {
        try {
          const sender = this.senders.get(row.channel);
          if (!sender || !sender.isConfigured()) {
            throw new Error(`No configured sender for channel "${row.channel}"`);
          }
          const { channels } = await this.userOf(row.userId);
          if (channels !== "all" && !channels.has(row.channel)) {
            throw new Error(`Channel "${row.channel}" is not one of this user's channels`);
          }

          await this.deliverToSender(row, sender);
          await this.store.outbox.markSent(row.id, now);
          return true;
        } catch (err) {
          span.status("error", formatError(err));
          this.onError?.(err, row);
          await this.handleFailure(row, now, formatError(err));
          return false;
        }
      }
    );
  }

  private async deliverToSender(
    row: OutboxRecord,
    sender: OutboxSender
  ): Promise<void> {
    const payload = row.payload;

    switch (row.kind) {
      case "text":
      case "question": {
        const text = extractText(payload);
        const metadata = isRecord(payload.metadata) ? payload.metadata : payload;
        await sender.sendText(text, {
          userId: row.userId,
          taskId: row.taskId ?? undefined,
          conversationId: row.conversationId ?? undefined,
          kind: row.kind,
          metadata,
        });
        return;
      }

      case "approval_request": {
        const prompt: OutboxApprovalPrompt = {
          userId: row.userId,
          approvalId: stringField(payload, "approvalId") ?? "",
          taskId: stringField(payload, "taskId") ?? row.taskId ?? "",
          level: payload.level === "full" ? "full" : "one_tap",
          summary: stringField(payload, "summary") ?? extractText(payload),
          approvalUrl: stringField(payload, "approvalUrl"),
          linksSentTo: linkChannelField(payload),
        };
        if (sender.sendApprovalRequest) {
          await sender.sendApprovalRequest(prompt);
          return;
        }
        const suffix = prompt.approvalUrl ? `\n${prompt.approvalUrl}` : "";
        await sender.sendText(`${prompt.summary}${suffix}`, {
          userId: row.userId,
          taskId: row.taskId ?? undefined,
          conversationId: row.conversationId ?? undefined,
          kind: row.kind,
        });
        return;
      }

      case "handoff_request": {
        const prompt: OutboxHandoffPrompt = {
          userId: row.userId,
          handoffId: stringField(payload, "handoffId") ?? "",
          taskId: stringField(payload, "taskId") ?? row.taskId ?? "",
          reason: stringField(payload, "reason") ?? extractText(payload),
          portalUrl: stringField(payload, "portalUrl") ?? "",
          linksSentTo: linkChannelField(payload),
        };
        if (sender.sendHandoffRequest) {
          await sender.sendHandoffRequest(prompt);
          return;
        }
        const suffix = prompt.portalUrl ? `\n${prompt.portalUrl}` : "";
        await sender.sendText(`${prompt.reason}${suffix}`, {
          userId: row.userId,
          taskId: row.taskId ?? undefined,
          conversationId: row.conversationId ?? undefined,
          kind: row.kind,
        });
        return;
      }

      case "callback": {
        if (!sender.placeOutboundCall) {
          throw new Error(
            `Sender for channel "${row.channel}" does not support outbound callbacks`
          );
        }
        const text = extractText(payload);
        const goal = stringField(payload, "goal");
        const res = await sender.placeOutboundCall({
          userId: row.userId,
          text,
          ...(goal ? { callback: { goal, answer: text } } : {}),
          taskId: row.taskId ?? undefined,
          conversationId: row.conversationId ?? undefined,
        });
        if (!res.placed) {
          throw new Error(res.error ?? "Outbound callback was not placed");
        }
        return;
      }

      default:
        throw new Error(`Unsupported outbox kind "${row.kind}"`);
    }
  }

  private async handleFailure(
    row: OutboxRecord,
    now: Date,
    errorMessage: string
  ): Promise<void> {
    const exhausted = row.attempts + 1 >= row.maxAttempts;
    const backoffMs = computeBackoffMs(
      row.attempts,
      this.baseBackoffMs,
      this.maxBackoffMs
    );
    const nextAttemptAt = new Date(now.getTime() + backoffMs);

    const { store } = await this.userOf(row.userId);
    await store.transaction(async (tx) => {
      await tx.outbox.markRetryOrFailed(
        row.id,
        nextAttemptAt,
        errorMessage,
        exhausted
      );

      if (
        exhausted &&
        row.kind === "callback" &&
        row.payload.fallbackChannel === "telegram"
      ) {
        const fallbackText =
          stringField(row.payload, "fallbackText") ??
          stringField(row.payload, "text") ??
          stringField(row.payload, "message") ??
          "Task update from phone callback.";

        await tx.outbox.enqueue({
          taskId: row.taskId,
          conversationId: row.conversationId,
          channel: "telegram",
          kind: "text",
          payload: {
            text: fallbackText,
            fromCallbackId: row.id,
          },
          nextAttemptAt: now,
        });
      }
    });
  }
}
