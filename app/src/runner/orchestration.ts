/**
 * Conversation state across tasks, and the lead's done-or-not check after helper rounds.
 * Pure functions; the runner supplies the records.
 */
import type { TaskRecord } from "../model/types";

/** Helper rounds the lead may run in one task before it must finish with what it has. */
export const MAX_HELPER_ROUNDS = 3;

/** A follow-up sees the previous request of its conversation if it ended within this window. */
export const PREVIOUS_TASK_WINDOW_MS = 24 * 60 * 60 * 1000;

const ENDED: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "could_not", "unconfirmed"]);

/**
 * The most recent other task of the same conversation that has ended within the window,
 * rendered for the new task's first message; null when there is none.
 */
export function previousTaskContext(
  current: Pick<TaskRecord, "id" | "createdAt">,
  conversationTasks: readonly TaskRecord[],
  now: Date = new Date(),
): string | null {
  const createdMs = Date.parse(current.createdAt);
  const prior = conversationTasks
    .filter((t) => t.id !== current.id && ENDED.has(t.status))
    .filter((t) => {
      const endMs = Date.parse(t.finishedAt ?? t.updatedAt);
      return Number.isFinite(endMs) && endMs <= (Number.isFinite(createdMs) ? createdMs : now.getTime()) + 1000 &&
        now.getTime() - endMs <= PREVIOUS_TASK_WINDOW_MS;
    })
    .sort((a, b) => Date.parse(b.finishedAt ?? b.updatedAt) - Date.parse(a.finishedAt ?? a.updatedAt));
  const last = prior[0];
  if (!last) return null;

  const lines: string[] = [
    "This conversation continues an earlier request. Treat the new goal as a follow-up to it unless it is clearly unrelated; reuse what was already found instead of checking it again.",
    `Earlier request (${last.status}): ${last.goal}`,
  ];
  if (last.summary && last.summary.trim()) {
    lines.push(`Earlier result: ${clip(last.summary.trim(), 1_800)}`);
  }
  const checked = last.checkpoint?.checked ?? [];
  if (checked.length > 0) {
    lines.push("Earlier findings:");
    for (const c of checked.slice(-12)) {
      lines.push(`- ${c.item}${c.result ? ` => ${clip(c.result, 300)}` : ""}`);
    }
  }
  return lines.join("\n");
}

export interface HelperRoundSummary {
  status: string;
  brief: string;
  report: string;
}

/**
 * The lead's done-or-not check appended to a run_helpers result: the owner's criteria,
 * which helpers did not finish, and what to do next. On the last round it says to finish.
 */
export function orchestratorRoundNote(
  round: number,
  criteria: readonly string[],
  reports: readonly HelperRoundSummary[],
  maxRounds: number = MAX_HELPER_ROUNDS,
): string {
  const lines: string[] = [`[Orchestrator check: helper round ${round} of ${maxRounds}]`];
  lines.push("Owner's criteria (what must be proven before finish):");
  if (criteria.length === 0) lines.push("- (none recorded: add them with reason kind criteria)");
  for (const c of criteria) lines.push(`- ${c}`);
  const failed = reports
    .map((r, i) => ({ ...r, n: i + 1 }))
    .filter((r) => r.status !== "done");
  if (failed.length > 0) {
    lines.push("Helpers that did not finish their brief:");
    for (const f of failed) lines.push(`- helper ${f.n} (${f.status}): ${clip(f.brief, 160)}`);
  } else {
    lines.push(`All ${reports.length} helpers finished their briefs.`);
  }
  if (round >= maxRounds) {
    lines.push(
      "This was the last helper round. Decide now with what you have: finish with done if every criterion is proven, otherwise finish with could_not and say exactly what is still unknown.",
    );
  } else {
    lines.push(
      "Decide now: for each criterion, is it proven by these reports or earlier results? If yes for all, call finish. If anything required is missing, unclear or came from a helper that did not finish, call run_helpers again with briefs ONLY for the missing parts (try a different site or approach where one failed). Do not repeat work that is already proven.",
    );
  }
  return lines.join("\n");
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Tools that open pages (in the browser or through read_page); withheld until the agent has searched the web once. */
const SEARCH_FIRST_TOOLS: ReadonlySet<string> = new Set(["observe", "look", "act", "navigate", "run_skill", "run_helpers", "hand_off", "seek", "read_page"]);

/**
 * Web search first (owner rule): until the task has made a web_search call, the model is
 * offered no browser tools and no read_page, so it narrows the question on the web and opens pages only for
 * what must be seen live. A run_script that called search() counts. With web tools off,
 * every tool is offered as before.
 */
export function toolsForTurn<T extends { name: string }>(
  all: readonly T[],
  turns: ReadonlyArray<{
    toolCalls: ReadonlyArray<{ name: string; children?: ReadonlyArray<{ toolName: string }> }>;
  }>,
  webToolsEnabled: boolean,
): T[] {
  if (!webToolsEnabled) return [...all];
  const searched = turns.some((t) =>
    t.toolCalls.some((c) => c.name === "web_search" || (c.children ?? []).some((r) => r.toolName === "web_search")),
  );
  return searched ? [...all] : all.filter((t) => !SEARCH_FIRST_TOOLS.has(t.name));
}
