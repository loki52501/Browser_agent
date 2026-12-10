/**
 * A harness is one user's agent: their store (every query filtered to them, and the connection
 * itself theirs under row-level security), memory, approval secrets, channels, browser and runner.
 * It is built from a UserId parsed at a boundary (session cookie, approval or portal token, linked
 * Telegram chat, verified Vapi caller number) and knows nothing of the panel or the shared
 * Chromium, so it can move into the agentic browser as is. Tasks of all harnesses share one slot
 * (TaskQueue).
 */
import type { RequestHandler, Response } from "express";
import type { Engine } from "./adapters/engine/Engine";
import type { AuthService } from "./auth/Auth";
import type { VapiCaller } from "./channels/vapi";
import { hashToken } from "./auth/crypto";
import type { UserId } from "./model/accounts";
import type { Store } from "./model/store/Store";
import type { Channel, TaskEvent } from "./model/types";
import type { HandoffManager } from "./runner/handoff";
import { TaskQueue } from "./runner/taskQueue";
import type { TaskRunner } from "./runner/taskRunner";

export type HarnessKind = "owner" | "member";

/** A user's phone line: what their calls act on, and the control URL of their live call. */
export interface PhoneLine {
  readonly caller: Extract<VapiCaller, { kind: "user" }>;
  liveControlUrl(): string | undefined;
}

export interface Harness {
  readonly userId: UserId;
  /** The owner keeps the shared visible browser and the terminal; a member's browser is their own. */
  readonly kind: HarnessKind;
  readonly store: Store;
  readonly runner: TaskRunner;
  readonly auth: AuthService;
  readonly handoffs: HandoffManager;
  /** The browser this user's tasks drive, and the takeover portal shows. */
  readonly engine: Engine;
  /** Where this user's screenshots go; the monitor serves a member nothing outside it. */
  readonly screenshotDir: string;
  /** The channels the outbox may deliver this user's messages on (each sender then finds this user's own chat or phone). */
  readonly channels: ReadonlySet<Channel> | "all";
  /** Calls from this user's verified number, and call-backs to it. */
  readonly phone: PhoneLine;
  close(): Promise<void>;
}

export interface HarnessesDeps {
  /** Every user's rows: the queue, and the token lookups that find a page's user. */
  all: Pick<Store, "tasks" | "approvals" | "handoffs">;
  ownerId: UserId;
  build(userId: UserId, kind: HarnessKind, queue: TaskQueue): Promise<Harness>;
}

export class Harnesses {
  readonly queue: TaskQueue;
  private readonly built = new Map<UserId, Promise<Harness>>();
  private readonly listeners = new Set<(event: TaskEvent, userId: UserId) => void>();

  constructor(private readonly deps: HarnessesDeps) {
    this.queue = new TaskQueue({ tasks: deps.all.tasks, runnerFor: async (userId) => (await this.for(userId)).runner });
  }

  get ownerId(): UserId {
    return this.deps.ownerId;
  }

  /** This user's harness, built on first use. */
  for(userId: UserId): Promise<Harness> {
    let harness = this.built.get(userId);
    if (!harness) {
      harness = this.deps.build(userId, userId === this.deps.ownerId ? "owner" : "member", this.queue).then((h) => {
        h.runner.onEvent((event) => {
          for (const listener of this.listeners) listener(event, userId);
        });
        return h;
      });
      // A failed build is not cached: the next request tries again.
      harness.catch(() => this.built.delete(userId));
      this.built.set(userId, harness);
    }
    return harness;
  }

  owner(): Promise<Harness> {
    return this.for(this.deps.ownerId);
  }

  /** The harness of the task an approval page token belongs to, or null for a token that names none. */
  async forApprovalToken(rawToken: string): Promise<Harness | null> {
    if (!rawToken) return null;
    const approval = await this.deps.all.approvals.getByTokenHash(hashToken(rawToken.trim()));
    return approval ? this.forTask(approval.taskId) : null;
  }

  /** The harness of the task a takeover portal token belongs to. */
  async forHandoffToken(rawToken: string): Promise<Harness | null> {
    if (!rawToken) return null;
    const handoff = await this.deps.all.handoffs.getByTokenHash(hashToken(rawToken.trim()));
    return handoff ? this.forTask(handoff.taskId) : null;
  }

  private async forTask(taskId: string): Promise<Harness | null> {
    const task = await this.deps.all.tasks.get(taskId);
    return task ? this.for(task.userId) : null;
  }

  /**
   * Serves each request from a handler over the requesting user's own harness, made on that
   * user's first request and kept. `userOf` reads the user a guard in front has signed in.
   */
  perUser(userOf: (res: Response) => UserId, make: (harness: Harness) => RequestHandler): RequestHandler {
    const handlers = new Map<UserId, RequestHandler>();
    return (req, res, next) => {
      const userId = userOf(res);
      this.for(userId).then((harness) => {
        let handler = handlers.get(userId);
        if (!handler) {
          handler = make(harness);
          handlers.set(userId, handler);
        }
        handler(req, res, next);
      }, next);
    };
  }

  /** Every harness's task events, with the user they belong to. */
  onEvent(listener: (event: TaskEvent, userId: UserId) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * After a restart: the user whose task held the slot resumes it first, then every other user
   * with queued work (whose tasks wait their turn in the queue).
   */
  async resumePending(): Promise<void> {
    const recoverable = await this.deps.all.tasks.listRecoverable();
    const users = [...new Set([...recoverable.filter((t) => t.status !== "queued"), ...recoverable].map((t) => t.userId))];
    for (const userId of users) await (await this.for(userId)).runner.resumePending();
  }

  async close(): Promise<void> {
    const all = await Promise.allSettled(this.built.values());
    await Promise.allSettled(all.flatMap((r) => (r.status === "fulfilled" ? [r.value.close()] : [])));
  }
}
