import { randomUUID } from "node:crypto";
import type { Approvals } from "./approvals";
import type { Engine } from "./engine/Engine";
import type { EventBus } from "./events";
import { approvalSummary, needsApproval } from "./gate";
import { detectVerificationGate, type Handoffs } from "./handoff";
import type { Planner, PreviousTaskContext } from "./planner/Planner";
import type { Channel, Decision, HandoffOutcome, Step, StepOutcome, TaskStatus } from "./types";

export interface RunnerDeps {
  engine: Engine;
  planner: Planner;
  approvals: Approvals;
  handoffs?: Handoffs;
  allowRealWeb?: boolean;
  getPortalBaseUrl?: () => string;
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

const MAX_LOCAL_LOOPS = 10;
const MAX_REAL_WEB_LOOPS = 60;
const REPLAY_PATH_TIMEOUT_MS = 5000;
const REPLAY_POLL_MS = 50;
const REPLAY_RETRY_DELAY_MS = 300;
const DEMO_SHOP_GOAL_RE = /\b(willow|cricket|kit bag|batting gloves|batting pads|match ball|demo shop)\b/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractExplicitUrl(goal: string): string | null {
  const match = goal.match(/https?:\/\/[^\s]+/i);
  if (!match) return null;
  try {
    return new URL(match[0].replace(/[.,!?)]+$/, "")).toString();
  } catch {
    return null;
  }
}

export class Runner {
  private state: "idle" | "running" | "waiting-approval" | "waiting-human" = "idle";
  private currentGoal: string | undefined = undefined;
  private activeRun: Promise<void> | null = null;
  private lastTaskContext: PreviousTaskContext | undefined = undefined;
  private readonly shopOrigin: string;
  private readonly allowRealWeb: boolean;
  private readonly now: () => number;

  constructor(private readonly deps: RunnerDeps) {
    this.shopOrigin = new URL(deps.shopUrl).origin;
    this.allowRealWeb = deps.allowRealWeb ?? false;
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

  status(): { state: "idle" | "running" | "waiting-approval" | "waiting-human"; goal?: string } {
    if (this.state === "idle") {
      return { state: "idle" };
    }
    return { state: this.state, goal: this.currentGoal };
  }

  idle(): Promise<void> {
    return this.activeRun ?? Promise.resolve();
  }

  private isAllowedUrl(parsed: URL): boolean {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (this.allowRealWeb) {
      return true;
    }
    return parsed.origin === this.shopOrigin;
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

  private async askHandoff(
    taskId: string,
    reason: string,
    url: string,
    channel: Channel,
  ): Promise<HandoffOutcome> {
    if (!this.deps.handoffs) {
      return "cancelled";
    }
    const { handoffId, token, outcome } = this.deps.handoffs.request(taskId, reason, url);
    const baseUrl = (this.deps.getPortalBaseUrl?.() ?? "http://127.0.0.1:4200").replace(/\/+$/, "");
    const portalUrl = `${baseUrl}/portal?token=${encodeURIComponent(token)}`;
    this.state = "waiting-human";
    this.deps.bus.emit({
      type: "handoff-requested",
      taskId,
      handoffId,
      reason,
      url,
      portalUrl,
      channel,
      at: this.now(),
    });
    const resolved = await outcome;
    this.state = "running";
    this.deps.bus.emit({
      type: "handoff-resolved",
      taskId,
      handoffId,
      outcome: resolved,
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
    let lastError: string | undefined = undefined;
    let memory: string | undefined = undefined;
    let lastResumedUrl: string | null = null;
    const previousTask = this.allowRealWeb ? this.lastTaskContext : undefined;
    const maxLoops = this.allowRealWeb ? MAX_REAL_WEB_LOOPS : MAX_LOCAL_LOOPS;
    const maxFailedLoops = this.allowRealWeb ? 4 : 2;

    const finish = (status: TaskStatus, summary: string) => {
      const at = this.now();
      if (this.allowRealWeb) {
        this.lastTaskContext = { goal, summary, ...(memory ? { memory } : {}) };
      }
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
      const explicitUrl = this.allowRealWeb ? extractExplicitUrl(goal) : null;
      if (explicitUrl) {
        await this.deps.engine.open(explicitUrl);
      } else if (!this.allowRealWeb || DEMO_SHOP_GOAL_RE.test(goal)) {
        await this.deps.engine.open(this.deps.shopUrl);
      } else {
        let hasLivePage = false;
        try {
          const existing = await this.deps.engine.url();
          hasLivePage = /^https?:\/\//i.test(existing);
        } catch {
          hasLivePage = false;
        }
        if (!hasLivePage) {
          await this.deps.engine.open(this.deps.shopUrl);
        }
      }

      for (let loop = 0; loop < maxLoops; loop++) {
        const currentUrl = await this.deps.engine.url();
        const parsedCurrent = new URL(currentUrl);
        if (!this.isAllowedUrl(parsedCurrent)) {
          finish("failed", `unexpected origin: ${parsedCurrent.origin}`);
          return;
        }

        const snapshot = await this.deps.engine.snapshot();
        const parsedSnapshot = new URL(snapshot.url);
        if (!this.isAllowedUrl(parsedSnapshot)) {
          finish("failed", `unexpected origin: ${parsedSnapshot.origin}`);
          return;
        }

        if (this.allowRealWeb && this.deps.handoffs && snapshot.url !== lastResumedUrl) {
          const detectedReason = detectVerificationGate(snapshot);
          if (detectedReason) {
            const outcome = await this.askHandoff(taskId, detectedReason, snapshot.url, channel);
            if (outcome !== "resumed") {
              finish(
                "cancelled",
                outcome === "timeout" ? "Verification timed out" : "Cancelled during verification",
              );
              return;
            }
            lastResumedUrl = snapshot.url;
            continue;
          }
        }

        const planStart = this.now();
        const plan = await this.deps.planner.plan({
          goal,
          profile: this.deps.profile,
          snapshot,
          done: [...done],
          ...(memory ? { memory } : {}),
          ...(previousTask ? { previousTask } : {}),
          ...(lastError ? { lastError } : {}),
        });
        const planEnd = this.now();
        if (plan.memory) {
          memory = plan.memory;
        }
        aiCalls += 1;
        this.deps.bus.emit({
          type: "ai-call",
          taskId,
          count: aiCalls,
          ms: planEnd - planStart,
          at: planEnd,
        });

        if (plan.needsHuman && this.deps.handoffs) {
          const reason = plan.humanReason || `Verification required on ${parsedSnapshot.host}`;
          const outcome = await this.askHandoff(taskId, reason, snapshot.url, channel);
          if (outcome !== "resumed") {
            finish(
              "cancelled",
              outcome === "timeout" ? "Verification timed out" : "Cancelled during verification",
            );
            return;
          }
          lastResumedUrl = snapshot.url;
          continue;
        }

        if (plan.done) {
          if (recorded.length > 0 && !this.allowRealWeb) {
            this.deps.recipes.save(goal, recorded);
          } else if (recorded.length > 0 && parsedSnapshot.origin === this.shopOrigin) {
            this.deps.recipes.save(goal, recorded);
          } else if (recorded.length > 0) {
            this.deps.recipes.save(goal, recorded);
          }
          finish("done", plan.summary);
          return;
        }

        const pathBefore = parsedSnapshot.pathname;
        const pageKeyBefore = `${parsedSnapshot.origin}${parsedSnapshot.pathname}${parsedSnapshot.search}`;
        let loopFailed = false;
        let loopError = "";

        for (const step of plan.steps) {
          if (needsApproval(step)) {
            const urlNow = await this.deps.engine.url();
            const parsedNow = new URL(urlNow);
            if (!this.isAllowedUrl(parsedNow)) {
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
          if (!this.isAllowedUrl(parsedAfter)) {
            finish("failed", `unexpected origin: ${parsedAfter.origin}`);
            return;
          }
          const pageKeyAfter = `${parsedAfter.origin}${parsedAfter.pathname}${parsedAfter.search}`;
          if (pageKeyAfter !== pageKeyBefore) {
            lastResumedUrl = null;
            break;
          }
        }

        if (loopFailed) {
          lastError = loopError;
          consecutiveFailedLoops += 1;
          if (consecutiveFailedLoops >= maxFailedLoops) {
            finish("failed", loopError);
            return;
          }
        } else {
          lastError = undefined;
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
      if (!this.isAllowedUrl(parsed)) {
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
          if (!this.isAllowedUrl(parsedAfter)) {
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
          if (!this.isAllowedUrl(parsedNow)) {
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
          if (!this.isAllowedUrl(parsedAfter)) {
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
