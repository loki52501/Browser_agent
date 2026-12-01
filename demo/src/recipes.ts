import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecipeSink } from "./runner";
import type { Step } from "./types";

export function groupByPage(
  recorded: { step: Step; path: string }[],
): { path: string; steps: Step[] }[] {
  const pages: { path: string; steps: Step[] }[] = [];
  for (const item of recorded) {
    const prev = pages.at(-1);
    if (prev && prev.path === item.path) {
      prev.steps.push(item.step);
    } else {
      pages.push({ path: item.path, steps: [item.step] });
    }
  }
  return pages;
}

export class FileRecipes implements RecipeSink {
  private counter = 0;

  constructor(private readonly dir: string) {}

  save(goal: string, recorded: { step: Step; path: string }[]): void {
    mkdirSync(this.dir, { recursive: true });
    const stamp = Date.now().toString().padStart(15, "0");
    const seq = String(this.counter++).padStart(6, "0");
    const filePath = join(this.dir, `${stamp}-${seq}.json`);
    const data = { goal, pages: groupByPage(recorded) };
    writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  }

  latest(): { goal: string; pages: { path: string; steps: Step[] }[] } | null {
    if (!existsSync(this.dir)) {
      return null;
    }
    const files = readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    const newest = files.at(-1);
    if (!newest) {
      return null;
    }
    const raw = readFileSync(join(this.dir, newest), "utf8");
    return JSON.parse(raw) as { goal: string; pages: { path: string; steps: Step[] }[] };
  }
}
