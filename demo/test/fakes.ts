import type { Engine } from "../src/engine/Engine";
import { groupByPage } from "../src/recipes";
import type { RecipeSink } from "../src/runner";
import type { PageElement, Snapshot, Step, StepOutcome } from "../src/types";

export class FakeEngine implements Engine {
  readonly ran: Step[] = [];
  private currentPath = "/";
  private readonly origin: string;

  constructor(
    private readonly pages: Record<string, PageElement[]>,
    private readonly transitions: Record<string, string>,
    origin = "http://127.0.0.1:4100",
  ) {
    this.origin = new URL(origin).origin;
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  async open(url: string): Promise<void> {
    const parsed = new URL(url);
    if (parsed.origin !== this.origin) {
      throw new Error(`origin not allowed: ${parsed.origin}`);
    }
    this.currentPath = parsed.pathname;
  }

  async url(): Promise<string> {
    return `${this.origin}${this.currentPath}`;
  }

  async snapshot(): Promise<Snapshot> {
    return {
      url: `${this.origin}${this.currentPath}`,
      title: this.currentPath,
      elements: (this.pages[this.currentPath] ?? []).map((el) => ({ ...el })),
    };
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    const elements = this.pages[this.currentPath] ?? [];
    for (const step of steps) {
      if (step.action !== "click" && step.action !== "fill" && step.action !== "select") {
        continue;
      }
      const matches = elements.filter((el) => el.role === step.role && el.name === step.name);
      if (step.nth && step.nth >= 1) {
        if (!matches[step.nth - 1]) {
          return [{ step, ok: false, error: `not found: ${step.role} "${step.name}" [#${step.nth}]`, ms: 0 }];
        }
        continue;
      }
      if (matches.length === 0) {
        return [{ step, ok: false, error: `not found: ${step.role} "${step.name}"`, ms: 0 }];
      }
      if (matches.length > 1) {
        return [{ step, ok: false, error: `ambiguous: ${step.role} "${step.name}"`, ms: 0 }];
      }
    }

    const outcomes: StepOutcome[] = [];
    for (const step of steps) {
      this.ran.push(step);
      if (step.action === "click") {
        const key = `${this.currentPath}|${step.role}|${step.name}`;
        const next = this.transitions[key];
        if (next) {
          this.currentPath = next;
        }
      } else if (step.action === "navigate") {
        const parsed = new URL(step.url);
        this.currentPath = parsed.pathname;
      }
      outcomes.push({ step, ok: true, ms: 0 });
    }
    return outcomes;
  }

  async screenshot(_filePath: string): Promise<void> {}
}

export class MemoryRecipes implements RecipeSink {
  private last: { goal: string; pages: { path: string; steps: Step[] }[] } | null = null;

  save(goal: string, recorded: { step: Step; path: string }[]): void {
    this.last = { goal, pages: groupByPage(recorded) };
  }

  latest(): { goal: string; pages: { path: string; steps: Step[] }[] } | null {
    return this.last;
  }
}
