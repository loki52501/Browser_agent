import type { PlanInput, Planner, PlanOutput } from "./Planner";

export class ScriptedPlanner implements Planner {
  constructor(private readonly byPath: Record<string, PlanOutput>) {}

  async plan(input: PlanInput): Promise<PlanOutput> {
    const path = new URL(input.snapshot.url).pathname;
    const plan = this.byPath[path];
    if (!plan) {
      throw new Error(`no scripted plan for path "${path}"`);
    }
    return plan;
  }
}
