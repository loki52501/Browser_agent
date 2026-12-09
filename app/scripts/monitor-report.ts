/**
 * Prints one CATScan trace as a tree with its totals, then checks those totals against the app's
 * own llm_calls and tool_calls rows for the task. Read-only: it only reads the database.
 * A task recorded before CATScan (no spans, or no telemetry tables yet) is shown from its rows.
 *
 *   npm run monitor:report -- <task id | last>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPgStores } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { SpanRecord, TraceSummary } from "../src/model/telemetry";
import type { LlmCallRecord, TaskRecord, ToolCallRecord } from "../src/model/types";
import { reattachOrphans, summarize } from "../src/monitor/summary";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

export function fmtMs(ms: number | null): string {
  if (ms === null) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function fmtUsd(usd: number | null): string {
  if (usd === null) return "unpriced";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

function fmtTok(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";
}

function spanDetail(s: SpanRecord): string {
  const parts: string[] = [];
  if (s.agent !== "lead" && s.agent !== "system") parts.push(s.agent);
  if (s.kind === "llm") {
    if (s.model) parts.push(s.model);
    if (s.tokens) parts.push(`in ${fmtTok(s.tokens.input)} out ${fmtTok(s.tokens.output)} cache ${fmtTok(s.tokens.cacheRead)}/${fmtTok(s.tokens.cacheWrite)}`);
    if (s.tokens) parts.push(fmtUsd(s.costUsd));
    if (s.phase === "after_answer") parts.push("after answer");
  }
  if (s.site) parts.push(s.site);
  for (const key of ["routing", "decision", "outcome", "attempt"]) {
    if (s.attrs[key] !== undefined && s.attrs[key] !== null) parts.push(`${key} ${String(s.attrs[key])}`);
  }
  if (s.attrs.reattached) parts.push("(parent lost in a restart)");
  if (s.status !== "ok") parts.push(`[${s.status}${s.error ? `: ${s.error.slice(0, 60)}` : ""}]`);
  return parts.join("  ");
}

function renderTree(spans: SpanRecord[], t0: number): string[] {
  const tree = reattachOrphans(spans);
  const children = new Map<string | null, SpanRecord[]>();
  for (const s of tree) {
    const key = s.parentSpanId;
    children.set(key, [...(children.get(key) ?? []), s]);
  }
  // Siblings in start order; on the same millisecond the one that ended first ran first.
  for (const list of children.values()) list.sort((a, b) => a.startedAt - b.startedAt || a.durationMs - b.durationMs);
  const lines: string[] = [];
  const walk = (s: SpanRecord, depth: number) => {
    const at = `${((s.startedAt - t0) / 1000).toFixed(1)}s`.padStart(8);
    const label = `${"  ".repeat(depth)}${s.kind} ${s.name}`;
    lines.push(`${at}  ${label.padEnd(44)} ${fmtMs(s.durationMs).padStart(7)}  ${spanDetail(s)}`.trimEnd());
    for (const c of children.get(s.spanId) ?? []) walk(c, depth + 1);
  };
  for (const root of children.get(null) ?? []) walk(root, 0);
  return lines;
}

function renderRows(llmRows: LlmCallRecord[], toolRows: ToolCallRecord[]): string[] {
  const lines: string[] = [];
  const turns = [...new Set([...llmRows.map((r) => r.turn), ...toolRows.map((r) => r.turn)])].sort((a, b) => a - b);
  for (const turn of turns) {
    lines.push(`  turn ${turn}`);
    for (const r of llmRows.filter((x) => x.turn === turn)) {
      lines.push(`    llm ${r.purpose}  ${r.model}  in ${fmtTok(r.inputTokens)} out ${fmtTok(r.outputTokens)} cache ${fmtTok(r.cacheReadTokens)}/${fmtTok(r.cacheWriteTokens)}  ${fmtMs(r.durationMs)}`);
    }
    const tools = toolRows.filter((x) => x.turn === turn);
    for (const r of tools.filter((x) => !x.parentToolCallId)) {
      lines.push(`    tool ${r.toolName}${r.isError ? " [error]" : ""}  ${fmtMs(r.durationMs)}`);
      for (const c of tools.filter((x) => x.parentToolCallId === r.id)) {
        lines.push(`      tool ${c.toolName}${c.isError ? " [error]" : ""}  ${fmtMs(c.durationMs)}`);
      }
    }
  }
  return lines;
}

/** Totals from the spans, set against the task's llm_calls and tool_calls rows. */
function renderCheck(spans: SpanRecord[], llmRows: LlmCallRecord[], toolRows: ToolCallRecord[]): string[] {
  const leadAll = spans.filter((s) => s.kind === "llm" && s.agent === "lead" && (s.name === "loop" || s.name === "completion_check"));
  const lead = leadAll.filter((s) => s.status === "ok");
  const lines: string[] = [];
  const verdict = (ok: boolean) => (ok ? "match" : "DIFFER");
  lines.push(`  model calls in llm_calls (the lead's loop and finish check): ${llmRows.length} rows, ${lead.length} spans: ${verdict(llmRows.length === lead.length)}`);
  const failed = leadAll.length - lead.length;
  if (failed > 0) lines.push(`    ${failed} failed lead model call${failed === 1 ? "" : "s"} (no row is written for a failed call)`);
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const column = { input: "inputTokens", output: "outputTokens", cacheRead: "cacheReadTokens", cacheWrite: "cacheWriteTokens" }[key] as keyof LlmCallRecord;
    const rows = llmRows.reduce((n, r) => n + Number(r[column]), 0);
    const fromSpans = lead.reduce((n, s) => n + (s.tokens?.[key] ?? 0), 0);
    lines.push(`    ${key} tokens: rows ${rows}, spans ${fromSpans}: ${verdict(rows === fromSpans)}`);
  }
  const toolSpans = spans.filter((s) => s.kind === "tool" && s.ref?.table === "tool_calls");
  const spanRefs = new Set(toolSpans.map((s) => s.ref!.id));
  const rowIds = new Set(toolRows.map((r) => r.id));
  const rowsWithoutSpan = toolRows.filter((r) => !spanRefs.has(r.id));
  const spansWithoutRow = toolSpans.filter((s) => !rowIds.has(s.ref!.id));
  lines.push(`  tool calls in tool_calls: ${toolRows.length} rows, ${toolSpans.length} spans pointing at them: ${verdict(rowsWithoutSpan.length === 0 && spansWithoutRow.length === 0)}`);
  for (const r of rowsWithoutSpan) lines.push(`    row without a span: ${r.toolName} (turn ${r.turn}${r.durationMs === 0 ? ", written on resume" : ""})`);
  for (const s of spansWithoutRow) lines.push(`    span without a row: ${s.name}`);
  const helperCalls = spans.filter((s) => s.kind === "llm" && s.agent !== "lead").length;
  const otherLead = spans.filter((s) => s.kind === "llm" && s.agent === "lead").length - leadAll.length;
  if (helperCalls + otherLead > 0) {
    lines.push(`  model calls with no llm_calls row before CATScan: ${helperCalls} by helpers, ${otherLead} other (seek, compose, memory)`);
  }
  return lines;
}

function header(s: TraceSummary): string[] {
  const l = s.layerMs;
  const share = (n: number) => pct(n, s.workMs);
  return [
    `Trace ${s.traceId}  "${s.goal}"`,
    `  ${s.channel ?? "-"}  ${s.status}  code ${s.codeVersion || "-"}  settings ${s.settingsHash || "-"}  started ${new Date(s.startedAt).toISOString()}`,
    `  wall ${fmtMs(s.wallMs)}  work ${fmtMs(s.workMs)}  queue ${fmtMs(s.queueMs)}  first update ${fmtMs(s.firstUpdateMs)}  answer ${fmtMs(s.answerMs)}  waiting for the owner ${fmtMs(s.ownerWaitMs)}`,
    `  Channel ${share(l.channel)}  AI ${share(l.ai)}  Tools ${share(l.tools)}  Store ${share(l.store)}  Owner ${share(l.owner)}  Runner ${share(l.runner)}`,
    `  ${s.llmCalls} model calls  ${s.toolCalls} tool calls (${s.toolErrors} errors)  ${s.turns} turns  ${s.helpers} helpers  ${s.scripts} scripts  ${s.gateBlocks} gate blocks  ${s.approvals} approvals  ${s.handoffs} hand-offs`,
    `  tokens in ${fmtTok(s.tokens.input)}  out ${fmtTok(s.tokens.output)}  cache read ${fmtTok(s.tokens.cacheRead)}  cache write ${fmtTok(s.tokens.cacheWrite)}  cost ${fmtUsd(s.costUsd)} (+${fmtUsd(s.afterAnswerCostUsd)} after the answer)`,
  ];
}

async function resolveTarget(store: Store, target: string, now: number): Promise<string> {
  if (target !== "last") return target;
  const page = await store.telemetry.listSummaries({ from: 0, to: now + 1, limit: 1 });
  const last = page.items[0];
  if (!last) throw new Error("No trace has been summarized yet; give a task id.");
  return last.traceId;
}

export async function buildReport(store: Store, target: string, now = Date.now()): Promise<string> {
  const traceId = await resolveTarget(store, target, now);
  let spans: SpanRecord[] = [];
  let missing: string | null = null;
  try {
    spans = await store.telemetry.listSpans(traceId);
  } catch (err) {
    missing = err instanceof Error ? err.message : String(err);
  }
  let task: TaskRecord | null = null;
  try {
    task = await store.tasks.get(traceId);
  } catch {
    task = null;
  }
  const llmRows = task ? await store.llmCalls.listByTask(task.id) : [];
  const toolRows = task ? await store.toolCalls.listByTask(task.id) : [];
  if (!task && spans.length === 0) throw new Error(`No task and no spans for ${traceId}.`);

  const lines: string[] = [];
  if (spans.length === 0) {
    lines.push(`Task ${traceId}  "${task!.goal}"  ${task!.channel}  ${task!.status}  ${task!.turnCount} turns`);
    lines.push(missing ? `  No telemetry tables (${missing}); shown from the app's rows.` : "  No spans recorded for this task (it ran before CATScan); shown from the app's rows.");
    lines.push("");
    lines.push(...renderRows(llmRows, toolRows));
    const tokens = (k: keyof LlmCallRecord) => llmRows.reduce((n, r) => n + Number(r[k]), 0);
    lines.push("");
    lines.push(`  ${llmRows.length} llm_calls rows: in ${tokens("inputTokens")} out ${tokens("outputTokens")} cache read ${tokens("cacheReadTokens")} cache write ${tokens("cacheWriteTokens")} tokens; ${toolRows.length} tool_calls rows (${toolRows.filter((r) => r.isError).length} errors)`);
    return lines.join("\n");
  }

  let summary = await store.telemetry.getSummary(traceId).catch(() => null);
  if (!summary) {
    const waits = task ? await store.telemetry.taskWaits(task.id) : { approvals: [], handoffs: [] };
    const outbox = task ? await store.outbox.listByTask(task.id) : [];
    summary = summarize({ traceId, spans, task, approvals: waits.approvals, handoffs: waits.handoffs, outbox, now });
    lines.push("(no stored summary yet: totals computed now)");
  }
  lines.push(...header(summary), "");
  lines.push(...renderTree(spans, Math.min(summary.startedAt, ...spans.map((s) => s.startedAt))), "");
  lines.push("Checked against the app's rows:");
  lines.push(...renderCheck(spans, llmRows, toolRows));
  return lines.join("\n");
}

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (!line || line.startsWith("#") || eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: npm run monitor:report -- <task id | last>");
    process.exitCode = 1;
    return;
  }
  loadDotEnv(path.join(APP_ROOT, ".env"));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("DATABASE_URL is required.");
    process.exitCode = 1;
    return;
  }
  // A report on any user's trace ("last" is the newest of anyone's): the all-users view.
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  try {
    console.log(await buildReport(stores.all, target));
  } finally {
    await stores.close();
  }
}

const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(`monitor-report failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
