import { randomUUID } from "node:crypto";
import type { Approvals } from "./approvals";
import type { Engine } from "./engine/Engine";
import type { EventBus } from "./events";
import { approvalSummary, needsApproval } from "./gate";
import type { Planner } from "./planner/Planner";
import type { Channel, Decision, Step, StepOutcome, TaskStatus } from "./types";

export interface RunnerDeps {
  engine: Engine;
  planner: Planner;
  approvals: Approvals;
  bus: EventBus;
  recipes: RecipeSink;
  shopUrl: string;
  profile: unknown;
  now?: () => number;
}

export interface RecipeSink {
  save(goal: string, recorded: { step: Step; path: string }[]): void;
  latest(): { goal: string; pages: { path: string; steps: Step[] }[] } | null;
}

const MAX_AI_LOOPS = 10;
const REPLAY_PATH_TIMEOUT_MS = 5000;
const REPLAY_POLL_MS = 50;
const REPLAY_RETRY_DELAY_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Runner {
  private state: "idle" | "running" | "waiting-approval" = "idle";
  private currentGoal: string | undefined = undefined;
  private activeRun: Promise<void> | null = null;
  private readonly shopOrigin: string;
  private readonly now: () => number;

  constructor(private readonly deps: RunnerDeps) {
    this.shopOrigin = new URL(deps.shopUrl).origin;
    this.now = deps.now ?? Date.now;
  }

  start(goal: string, channel: Channel): { taskId: string } | { busy: true } {
    if (this.state !== "idle") {
      return { busy: true };
    }
    const taskId = randomUUID();
    this.state = "running";
    this.currentGoal = goal;
    this.activeRun = this.runAi(taskId, goal, channel).finally(() => {
      this.state = "idle";
      this.currentGoal = undefined;
      this.activeRun = null;
    });
    return { taskId };
  }

  replay(channel: Channel): { taskId: string } | { busy: true } | { none: true } {
    if (this.state !== "idle") {
      return { busy: true };
    }
    const recipe = this.deps.recipes.latest();
    if (!recipe) {
      return { none: true };
    }
    const taskId = randomUUID();
    this.state = "running";
    this.currentGoal = recipe.goal;
    this.activeRun = this.runReplay(taskId, recipe, channel).finally(() => {
      this.state = "idle";
      this.currentGoal = undefined;
      this.activeRun = null;
    });
    return { taskId };
  }

  status(): { state: "idle" | "running" | "waiting-approval"; goal?: string } {
    if (this.state === "idle") {
      return { state: "idle" };
    }
    return { state: this.state, goal: this.currentGoal };
  }

  idle(): Promise<void> {
    return this.activeRun ?? Promise.resolve();
  }

  private async askApproval(taskId: string, summary: string, channel: Channel): Promise<Decision> {
    const { approvalId, decision } = this.deps.approvals.request(taskId, summary);
    this.state = "waiting-approval";
    this.deps.bus.emit({
      type: "approval-requested",
      taskId,
      approvalId,
      summary,
      channel,
      at: this.now(),
    });
    const resolved = await decision;
    this.state = "running";
    this.deps.bus.emit({
      type: "approval-resolved",
      taskId,
      approvalId,
      decision: resolved,
      at: this.now(),
    });
    return resolved;
  }

  private async runAi(taskId: string, goal: string, channel: Channel): Promise<void> {
    const startedAt = this.now();
    this.deps.bus.emit({ type: "task-started", taskId, goal, channel, mode: "ai", at: startedAt });

    let aiCalls = 0;
    let stepIndex = 0;
    const recorded: { step: Step; path: string }[] = [];
    const done: Step[] = [];
    let consecutiveFailedLoops = 0;

    const finish = (status: TaskStatus, summary: string) => {
      const at = this.now();
      this.deps.bus.emit({
        type: "task-finished",
        taskId,
        status,
        summary,
        aiCalls,
        ms: at - startedAt,
        mode: "ai",
        channel,
        at,
      });
    };

    try {
      await this.deps.engine.open(this.deps.shopUrl);

      for (let loop = 0; loop < MAX_AI_LOOPS; loop++) {
        const currentUrl = await this.deps.engine.url();
        const parsedCurrent = new URL(currentUrl);
        if (parsedCurrent.origin !== this.shopOrigin) {
          finish("failed", `unexpected origin: ${parsedCurrent.origin}`);
          return;
        }

        const snapshot = await this.deps.engine.snapshot();
        const parsedSnapshot = new URL(snapshot.url);
        if (parsedSnapshot.origin !== this.shopOrigin) {
          finish("failed", `unexpected origin: ${parsedSnapshot.origin}`);
          return;
        }

        const planStart = this.now();
        const plan = await this.deps.planner.plan({
          goal,
          profile: this.deps.profile,
          snapshot,
          done: [...done],
        });
        const planEnd = this.now();
        aiCalls += 1;
        this.deps.bus.emit({
          type: "ai-call",
          taskId,
          count: aiCalls,
          ms: planEnd - planStart,
          at: planEnd,
        });

        if (plan.done) {
          this.deps.recipes.save(goal, recorded);
          finish("done", plan.summary);
          return;
        }

        const pathBefore = parsedSnapshot.pathname;
        let loopFailed = false;
        let loopError = "";

        for (const step of plan.steps) {
          if (needsApproval(step)) {
            const urlNow = await this.deps.engine.url();
            const parsedNow = new URL(urlNow);
            if (parsedNow.origin !== this.shopOrigin) {
              finish("failed", `unexpected origin: ${parsedNow.origin}`);
              return;
            }
            const decision = await this.askApproval(taskId, approvalSummary(step, urlNow), channel);
            if (decision !== "approve") {
              finish("cancelled", decision === "timeout" ? "Approval timed out" : "Cancelled by user");
              return;
            }
          }

          const outcomes = await this.deps.engine.act([step]);
          const outcome = outcomes[0] ?? { step, ok: false, error: "no outcome", ms: 0 };
          this.deps.bus.emit({
            type: "step",
            taskId,
            index: stepIndex++,
            step,
            ok: outcome.ok,
            ms: outcome.ms,
            at: this.now(),
          });

          if (!outcome.ok) {
            loopFailed = true;
            loopError = outcome.error ?? "step failed";
            break;
          }

          recorded.push({ step, path: pathBefore });
          done.push(step);

          const urlAfter = await this.deps.engine.url();
          const parsedAfter = new URL(urlAfter);
          if (parsedAfter.origin !== this.shopOrigin) {
            finish("failed", `unexpected origin: ${parsedAfter.origin}`);
            return;
          }
          if (parsedAfter.pathname !== pathBefore) {
            break;
          }
        }

        if (loopFailed) {
          consecutiveFailedLoops += 1;
          if (consecutiveFailedLoops >= 2) {
            finish("failed", loopError);
            return;
          }
        } else {
          consecutiveFailedLoops = 0;
        }
      }

      finish("failed", "exceeded maximum planning steps");
    } catch (err) {
      finish("failed", err instanceof Error ? err.message : String(err));
    }
  }

  private async waitForPath(expectedPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const deadline = Date.now() + REPLAY_PATH_TIMEOUT_MS;
    while (true) {
      const currentUrl = await this.deps.engine.url();
      const parsed = new URL(currentUrl);
      if (parsed.origin !== this.shopOrigin) {
        return { ok: false, error: `unexpected origin: ${parsed.origin}` };
      }
      if (parsed.pathname === expectedPath) {
        return { ok: true };
      }
      if (Date.now() >= deadline) {
        return { ok: false, error: `timed out waiting for path "${expectedPath}"` };
      }
      await sleep(REPLAY_POLL_MS);
    }
  }

  private async runReplayBatch(
    taskId: string,
    batch: Step[],
    nextIndex: () => number,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const attempt = async (): Promise<
      { ok: true; outcomes: StepOutcome[] } | { ok: false; outcomes: StepOutcome[]; error: string }
    > => {
      try {
        const outcomes = await this.deps.engine.act(batch);
        const failed = outcomes.find((o) => !o.ok);
        if (failed) {
          return { ok: false, outcomes, error: failed.error ?? "step failed" };
        }
        if (outcomes.length !== batch.length) {
          return { ok: false, outcomes, error: "incomplete step outcomes" };
        }
        return { ok: true, outcomes };
      } catch (err) {
        return {
          ok: false,
          outcomes: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    let res = await attempt();
    if (!res.ok) {
      await sleep(REPLAY_RETRY_DELAY_MS);
      res = await attempt();
    }

    for (const outcome of res.outcomes) {
      this.deps.bus.emit({
        type: "step",
        taskId,
        index: nextIndex(),
        step: outcome.step,
        ok: outcome.ok,
        ms: outcome.ms,
        at: this.now(),
      });
    }

    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  private async runReplay(
    taskId: string,
    recipe: { goal: string; pages: { path: string; steps: Step[] }[] },
    channel: Channel,
  ): Promise<void> {
    const startedAt = this.now();
    this.deps.bus.emit({
      type: "task-started",
      taskId,
      goal: recipe.goal,
      channel,
      mode: "replay",
      at: startedAt,
    });

    let stepIndex = 0;

    const finish = (status: TaskStatus, summary: string) => {
      const at = this.now();
      this.deps.bus.emit({
        type: "task-finished",
        taskId,
        status,
        summary,
        aiCalls: 0,
        ms: at - startedAt,
        mode: "replay",
        channel,
        at,
      });
    };

    try {
      await this.deps.engine.open(this.deps.shopUrl);

      for (const page of recipe.pages) {
        const arrived = await this.waitForPath(page.path);
        if (!arrived.ok) {
          finish("failed", arrived.error);
          return;
        }

        let batch: Step[] = [];
        const flushBatch = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
          if (batch.length === 0) return { ok: true };
          const toRun = batch;
          batch = [];
          const res = await this.runReplayBatch(taskId, toRun, () => stepIndex++);
          if (!res.ok) return res;
          const urlAfter = await this.deps.engine.url();
          const parsedAfter = new URL(urlAfter);
          if (parsedAfter.origin !== this.shopOrigin) {
            return { ok: false, error: `unexpected origin: ${parsedAfter.origin}` };
          }
          return { ok: true };
        };

        for (const step of page.steps) {
          if (!needsApproval(step)) {
            batch.push(step);
            continue;
          }

          const flushed = await flushBatch();
          if (!flushed.ok) {
            finish("failed", flushed.error);
            return;
          }

          const urlNow = await this.deps.engine.url();
          const parsedNow = new URL(urlNow);
          if (parsedNow.origin !== this.shopOrigin) {
            finish("failed", `unexpected origin: ${parsedNow.origin}`);
            return;
          }

          const decision = await this.askApproval(taskId, approvalSummary(step, urlNow), channel);
          if (decision !== "approve") {
            finish("cancelled", decision === "timeout" ? "Approval timed out" : "Cancelled by user");
            return;
          }

          const res = await this.runReplayBatch(taskId, [step], () => stepIndex++);
          if (!res.ok) {
            finish("failed", res.error);
            return;
          }

          const urlAfter = await this.deps.engine.url();
          const parsedAfter = new URL(urlAfter);
          if (parsedAfter.origin !== this.shopOrigin) {
            finish("failed", `unexpected origin: ${parsedAfter.origin}`);
            return;
          }
        }

        const flushed = await flushBatch();
        if (!flushed.ok) {
          finish("failed", flushed.error);
          return;
        }
      }

      finish("done", `Replayed: ${recipe.goal}`);
    } catch (err) {
      finish("failed", err instanceof Error ? err.message : String(err));
    }
  }
}
