import type { Store } from "../store/Store";
import type { SkillRecord, SkillStepTemplate, Step } from "../types";
import type { CreateSkillFromStepsInput, SkillService } from "./Memory";

const PLACEHOLDER_REGEX = /\{\{(\w+)\}\}/g;
const VALID_PARAM_NAME = /^\w+$/;

const SKILL_HELPED_CONFIDENCE_DELTA = 0.1;
const SKILL_FAILED_CONFIDENCE_DELTA = -0.15;

function collectStepPlaceholders(tmpl: SkillStepTemplate): string[] {
  const found: string[] = [];
  const collectFrom = (text: unknown): void => {
    if (typeof text !== "string") {
      return;
    }
    for (const match of text.matchAll(PLACEHOLDER_REGEX)) {
      found.push(match[1]);
    }
  };

  collectFrom(tmpl.pathPattern);
  const step = tmpl.step;
  if ("name" in step) collectFrom(step.name);
  if ("value" in step) collectFrom(step.value);
  if ("url" in step) collectFrom(step.url);
  if ("key" in step) collectFrom(step.key);
  return found;
}

function substitutePlaceholders(
  text: string,
  params: Record<string, string>,
): string {
  return text.replace(PLACEHOLDER_REGEX, (_match, key: string) => {
    if (!(key in params) || params[key] === undefined) {
      throw new Error(`Missing skill parameter "${key}"`);
    }
    return params[key];
  });
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function computeSkillRelevance(skill: SkillRecord, goal: string): number {
  const normalizedGoal = goal.trim().toLowerCase();
  if (normalizedGoal.length === 0) {
    return 0;
  }

  const haystack = [
    skill.name,
    skill.goalPattern,
    skill.site,
    ...skill.parameters.map((p) => `${p.name} ${p.description}`),
  ]
    .join(" ")
    .toLowerCase();

  const tokens = tokenize(normalizedGoal);
  let matched = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) {
      matched += 1;
    }
  }

  const tokenRatio = tokens.length > 0 ? matched / tokens.length : 0;
  const phraseBonus =
    skill.name.toLowerCase().includes(normalizedGoal) ||
    skill.goalPattern.toLowerCase().includes(normalizedGoal)
      ? 1
      : 0;

  return tokenRatio * 2 + phraseBonus;
}

/**
 * Manages parameterized browser skills: placeholder validation, safe step
 * instantiation, relevance-ranked lookup, and execution outcome tracking.
 */
export class SkillManager implements SkillService {
  constructor(private readonly store: Store) {}

  async get(id: string): Promise<SkillRecord | null> {
    return this.store.skills.get(id);
  }

  async listActive(): Promise<SkillRecord[]> {
    return this.store.skills.listActive();
  }

  async findMatching(goal: string, site?: string): Promise<SkillRecord[]> {
    const matches = await this.store.skills.search(goal, site);
    return matches
      .map((skill) => ({
        skill,
        relevance: computeSkillRelevance(skill, goal),
      }))
      .sort(
        (a, b) =>
          b.relevance - a.relevance ||
          b.skill.confidence - a.skill.confidence ||
          b.skill.timesHelped - a.skill.timesHelped ||
          b.skill.updatedAt.localeCompare(a.skill.updatedAt),
      )
      .map((item) => item.skill);
  }

  async createFromSteps(
    input: CreateSkillFromStepsInput,
  ): Promise<SkillRecord> {
    const name = input.name.trim();
    const goalPattern = input.goalPattern.trim();
    const site = input.site.trim();

    if (name.length === 0 || goalPattern.length === 0 || site.length === 0) {
      throw new Error("Skill name, goalPattern, and site must not be empty");
    }
    if (input.steps.length === 0) {
      throw new Error("Skill must contain at least one step");
    }

    const declaredNames = new Set<string>();
    for (const param of input.parameters) {
      if (!VALID_PARAM_NAME.test(param.name)) {
        throw new Error(
          `Invalid skill parameter name "${param.name}": must match /^\\w+$/`,
        );
      }
      if (declaredNames.has(param.name)) {
        throw new Error(`Duplicate skill parameter "${param.name}"`);
      }
      declaredNames.add(param.name);
    }

    for (const tmpl of input.steps) {
      for (const placeholder of collectStepPlaceholders(tmpl)) {
        if (!declaredNames.has(placeholder)) {
          throw new Error(
            `Skill step references undeclared parameter "{{${placeholder}}}"`,
          );
        }
      }
    }

    return this.store.skills.create({
      name,
      goalPattern,
      site,
      parameters: input.parameters,
      steps: input.steps,
      confidence: 0.5,
      sourceTaskId: input.sourceTaskId ?? null,
    });
  }

  instantiateSteps(
    skill: SkillRecord,
    params: Record<string, string>,
  ): Step[] {
    for (const param of skill.parameters) {
      if (
        param.required &&
        (!(param.name in params) || params[param.name] === undefined)
      ) {
        throw new Error(`Missing required skill parameter "${param.name}"`);
      }
    }

    return skill.steps.map((tmpl) => {
      const step = structuredClone(tmpl.step);
      if ("name" in step && typeof step.name === "string") {
        step.name = substitutePlaceholders(step.name, params);
      }
      if ("value" in step && typeof step.value === "string") {
        step.value = substitutePlaceholders(step.value, params);
      }
      if ("url" in step && typeof step.url === "string") {
        step.url = substitutePlaceholders(step.url, params);
      }
      if ("key" in step && typeof step.key === "string") {
        step.key = substitutePlaceholders(step.key, params);
      }
      return step;
    });
  }

  async recordOutcome(id: string, helped: boolean): Promise<void> {
    await this.store.skills.recordStats(id, {
      usedDelta: 1,
      helpedDelta: helped ? 1 : 0,
      confidenceDelta: helped
        ? SKILL_HELPED_CONFIDENCE_DELTA
        : SKILL_FAILED_CONFIDENCE_DELTA,
      lastUsedAt: new Date(),
    });
  }
}
