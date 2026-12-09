import type { UserId } from "../model/accounts";
import type { Store } from "../model/store/Store";
import type { TaskRecord } from "../model/types";

/** What the queue needs from one user's runner. */
export interface QueuedRunner {
  /** Marks a queued task of this runner's user running and starts its loop. */
  startQueued(task: TaskRecord): Promise<void>;
}

export interface TaskQueueDeps {
  /** Every user's tasks: the slot is global. */
  tasks: Pick<Store["tasks"], "getActive" | "getNextQueued">;
  runnerFor(userId: UserId): Promise<QueuedRunner>;
}

/**
 * One task at a time across every user's harness: the lock that orders inbound changes, which
 * runner holds the slot, and which queued task (of any user, oldest first) starts next.
 */
export class TaskQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly holders = new Set<object>();

  constructor(private readonly deps: TaskQueueDeps) {}

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  hold(holder: object): void {
    this.holders.add(holder);
  }

  release(holder: object): void {
    this.holders.delete(holder);
  }

  /** A task of any user holds the slot: a loop running here, or a task waiting in the database. */
  async busy(): Promise<boolean> {
    return this.holders.size > 0 || (await this.deps.tasks.getActive()) !== null;
  }

  /** When the slot is free, starts the oldest queued task of any user in that user's runner. */
  startNext(): Promise<void> {
    return this.withLock(async () => {
      if (await this.busy()) return;
      const next = await this.deps.tasks.getNextQueued();
      if (!next) return;
      await (await this.deps.runnerFor(next.userId)).startQueued(next);
    });
  }
}
