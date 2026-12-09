/**
 * Replays one lead turn of a stored task against the real model and counts which tool it picks.
 *
 *   npx tsx scripts/lead-probe.ts <taskId> <turn> [samples=6] [variant=base]
 *
 * The request is rebuilt the way runTaskLoop builds it: the stored turns before <turn>, the
 * criteria noted before it, memory retrieval and persona. Memory is retrieved as it is today, so
 * episodes written after the task (its own included) can steer the replay: check with mem=/mem-
 * and PROBE_SKIP_TEXT. Variants change one input at a time:
 *   base        as the runner sends it
 *   no-memory   without the retrieved memory notes
 *   no-previous without the previous task of the same conversation
 *   prompt=FILE with the system prompt read from FILE
 *   mem=PREFIX  only the memory lines that start with [PREFIX] (rule, episode, ...)
 *   mem-PREFIX  the memory without the lines that start with [PREFIX]
 * It writes nothing to the store. A pick shows note kinds (reason:criteria) and run_helpers as
 * run_helpers:N[start hosts], with dupUrl when two helpers share a startUrl; PROBE_VERBOSE=1
 * prints each sample's tool inputs to stderr.
 * PROBE_NO_MEMORY=1 turns memory off with any variant. PROBE_SKIP_TEXT drops memory lines containing that text (e.g. the episode of the task itself).
 */
import fs from "node:fs";
import { AnthropicLlm } from "../src/adapters/llm/anthropic";
import { loadConfig } from "../src/config";
import { PersonaManager } from "../src/model/memory/persona";
import { TwoStageRetriever } from "../src/model/memory/retrieval";
import { DefaultSignatureBuilder } from "../src/model/memory/signature";
import { RuleJudge } from "../src/adapters/judge/ruleJudge";
import { createPgStores } from "../src/model/store/pgStore";
import { formatOwnerNow } from "../src/runner/completion";
import { buildLlmContext } from "../src/runner/contextBuilder";
import { toolsForTurn } from "../src/runner/orchestration";
import { TaskRunner } from "../src/runner/taskRunner";
import { RUNNER_TOOLS } from "../src/runner/tools";

const [taskId, turnArg, samplesArg = "6", variant = "base"] = process.argv.slice(2);
if (!taskId || !turnArg) throw new Error("usage: lead-probe <taskId> <turn> [samples] [variant]");
const turn = Number(turnArg);

const config = loadConfig();
const stores = createPgStores({ connectionString: config.databaseUrl, appRole: false });
// The task's own user's harness: its memory is what the lead saw.
const taskUser = (await stores.all.tasks.get(taskId))?.userId;
if (!taskUser) throw new Error(`no task ${taskId}`);
const store = stores.forUser(taskUser);
// Read-only: memory retrieval would log itself and count retrievals in the live store.
store.retrievalLogs.append = async () => ({}) as never;
store.knowledge.recordStats = async () => null;
store.skills.recordStats = async () => null;
const llm = new AnthropicLlm({ apiKey: config.anthropicApiKey!, model: config.plannerModel });
const persona = new PersonaManager(store);
const judge = new RuleJudge();
const runner = new TaskRunner({
  store,
  llm,
  engine: { url: async () => "about:blank" } as never,
  webTools: null,
  retriever: new TwoStageRetriever(store),
  signatureBuilder: new DefaultSignatureBuilder({ classifyPageType: (s) => judge.classifyPageType(s) }),
  persona,
  log: () => {},
} as never);
const r = runner as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

const task = await store.tasks.get(taskId);
if (!task) throw new Error(`no task ${taskId}`);
const settings = await store.settings.get();
const { turns: allTurns, latestSnapshot } = await r.buildContextTurnsFromStore.call(runner, taskId);
const turns = allTurns.filter((t: { turn: number }) => t.turn < turn);
const memory =
  variant === "no-memory" || process.env.PROBE_NO_MEMORY
    ? undefined
    : await r.retrieveTurnMemory.call(
        runner, task, turn, settings, latestSnapshot ?? { url: "about:blank", title: "", elements: [] },
        false, 1, null, () => {},
      );
const lines = (memory ?? "").split("\n").filter((l: string) => !(process.env.PROBE_SKIP_TEXT && l.includes(process.env.PROBE_SKIP_TEXT)));
const keep = (l: string) =>
  variant.startsWith("mem=") ? l.startsWith(`[${variant.slice(4)}]`) : variant.startsWith("mem-") ? !l.startsWith(`[${variant.slice(4)}]`) : true;
const memoryText = memory === undefined ? undefined : lines.filter(keep).join("\n") || undefined;
const systemPrompt = variant.startsWith("prompt=") ? fs.readFileSync(variant.slice(7), "utf8") : undefined;

const criteriaBefore = (await store.toolCalls.listByTask(taskId))
  .filter((c) => c.turn < turn && c.toolName === "reason" && c.args.kind === "criteria")
  .map((c) => String(c.args.text));

// A follow-up in the same conversation starts from the previous request's result, as in runTaskLoop.
const previousTaskSummary = variant === "no-previous" ? null : await r.loadPreviousTaskContext.call(runner, task);
const context = buildLlmContext({
  goal: task.goal,
  previousTaskSummary: previousTaskSummary ?? undefined,
  // The stored checkpoint is the final one: rebuild its criteria from the notes made before <turn>.
  checkpoint: { ...task.checkpoint, criteria: criteriaBefore, checked: [], next: "", finishRejections: 0 },
  tools: toolsForTurn(RUNNER_TOOLS, turns, true),
  turns,
  stablePersonaText: await persona.formatStableFactsBlock(),
  retrievedMemoryText: memoryText,
  systemPrompt,
  // The time the task ran, sent as the runner sends the owner's local time (UTC here).
  now: formatOwnerNow(new Date(task.createdAt), "UTC"),
  fullTurnsKept: settings.fullTurnsKept,
  contextTokenBudget: settings.contextTokenBudget,
});

if (process.env.PROBE_DUMP) fs.writeFileSync(process.env.PROBE_DUMP, JSON.stringify({ memory, previousTaskSummary, context }, null, 2));

/** run_helpers:N with each helper's start host, and "dupUrl" when two helpers share a startUrl. */
function helpersLabel(helpers: Array<{ startUrl?: string }> = []): string {
  const urls = helpers.map((h) => h.startUrl ?? "-");
  const hosts = urls.map((u) => (URL.canParse(u) ? new URL(u).host.replace(/^www\./, "") : u));
  return `run_helpers:${helpers.length}[${hosts.join(",")}]${new Set(urls).size < urls.length ? "dupUrl" : ""}`;
}

const samples = Number(samplesArg);
const picks = await Promise.all(
  Array.from({ length: samples }, async () => {
    const res = await llm.call({ systemBlocks: context.systemBlocks, tools: context.tools, messages: context.messages, effort: "low" });
    if (process.env.PROBE_VERBOSE) console.error(JSON.stringify(res.toolUses ?? res.text));
    return (res.toolUses ?? []).map((u: { name: string; input: Record<string, unknown> }) => {
      if (u.name === "act") return `act:${(u.input.steps as Array<{ action: string }>)?.[0]?.action}`;
      if (u.name === "reason" || u.name === "note") return `${u.name}:${u.input.kind}`;
      if (u.name === "run_helpers") return helpersLabel(u.input.helpers as Array<{ startUrl?: string }>);
      return u.name;
    }).join("+") || "(text)";
  }),
);
const tally = new Map<string, number>();
for (const p of picks) tally.set(p, (tally.get(p) ?? 0) + 1);
console.log(`${variant} turn ${turn} (${turns.length} prior turns, memory ${memoryText ? memoryText.length + " chars" : "none"}):`,
  [...tally].map(([k, v]) => `${k}×${v}`).join("  "));
await stores.close();
process.exit(0);
