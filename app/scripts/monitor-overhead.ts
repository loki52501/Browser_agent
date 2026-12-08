/**
 * What CATScan costs a task (plan §6.5): the same scripted task run with monitoring on and with
 * MONITOR=off. The model, browser, web tools and store are the fakes (scripted model, fake
 * browser, in-memory store), so a run is only the agent's own work: the runner loop, prompts,
 * the gate, helpers, the store calls and, when on, the spans.
 *
 *   npm run monitor:overhead                                  6 processes per side, 10 runs each
 *   npm run monitor:overhead -- --rounds 10 --runs 20 --warmup 5
 *
 * Each side runs in its own process, and the processes alternate (on, off, off, on, ...). One
 * process for both sides would be wrong: the tracer's AsyncLocalStorage turns on promise hooks
 * for the whole process, so "off" runs after an "on" run would pay part of the cost.
 * Each process has one store and one monitor, as main.ts does; each run gets a fresh runner and
 * scripted model, built before the clock starts, and the store is emptied after it. The clock
 * covers submitMessage to waitForIdle (the task). When the task's root span ends, the summarizer
 * flushes the recorder and writes the summary at once, so with the in-memory store most of that
 * work lands inside the clock. What is left for monitor.flush() is timed apart. Every run must
 * end "done" with run_helpers, finish and no tool errors, or the script exits 1.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { LlmAdapter, LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { createMonitor, type Monitor } from "../src/monitor";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "../test/fakes";

const SHOP = "http://127.0.0.1:4100";
const LEAD = "claude-opus-5-5";
const HELPER = "claude-haiku-5-5";
/** Real tasks, for scale: the 2-helper live test took 68 s, broad runs 2.5 to 3.3 min (memory.yaml, 3 Dec 2026). */
const REAL_TASK_MS = { "2-helper live test": 68_000, "broad run": 150_000 };

/** A page about the size the real browser returns: page text is cut at 1,800 characters. */
const pageText = Array.from({ length: 30 }, (_, i) => `Showtime ${i + 1}: 4:${String(i).padStart(2, "0")} PM, $${12 + (i % 5)}.`).join(" ").padEnd(1_800, " Seats left.");
const elements = Array.from({ length: 40 }, (_, i) => ({ ref: `e${i + 1}`, role: i % 4 === 0 ? "button" : "link", name: `Showtime ${i + 1}` }));
const engine = () => new FakeEngine({ initialUrl: `${SHOP}/`, pages: { "/": { title: "Showtimes", elements, pageText } } });

let seq = 0;
const use = (name: string, input: Record<string, unknown>): LlmToolUse => ({ id: `toolu_overhead_${++seq}`, name, input });
const reply = (model: string, ...toolUses: LlmToolUse[]): LlmCallResponse => ({
  contentBlocks: toolUses.map((u) => ({ type: "tool_use" as const, ...u })),
  text: "",
  toolUses,
  stopReason: "tool_use",
  usage: { inputTokens: 2_400, outputTokens: 180, cacheReadTokens: 9_000, cacheWriteTokens: 0 },
  durationMs: 0,
  model,
});

function lastToolCallId(req: LlmCallRequest, name: string): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    for (const b of req.messages[i].content) if (b.type === "tool_use" && b.name === name) return b.id;
  }
  throw new Error(`no ${name} call to cite`);
}

/** Search, two helpers, a look with a screenshot, a click, a second look, a cited finish; the checker agrees. */
function lead(): FakeLlm {
  return new FakeLlm()
    .queueCall(() => reply(LEAD, use("web_search", { queries: ["showtimes near Berkeley"] }), use("reason", { kind: "criteria", text: "The 4:05 PM price" })))
    .queueCall(() => reply(LEAD, use("run_helpers", { helpers: [{ brief: "Check the 4:05 PM price" }, { brief: "Check seats left at 4:05 PM" }] })))
    .queueCall(() => reply(LEAD, use("observe", { includeScreenshot: true })))
    .queueCall(() => reply(LEAD, use("act", { steps: [{ action: "click", role: "link", name: "Showtime 6" }] })))
    .queueCall(() => reply(LEAD, use("observe", {})))
    .queueCall((req) =>
      reply(LEAD, use("finish", { status: "done", summary: "4:05 PM is $12.", evidence: [{ criterion: "The 4:05 PM price", toolCallId: lastToolCallId(req, "observe"), quote: "4:05 PM, $12" }] }))
    )
    .queueJsonData({ verdict: "met", reason: "ok" }, { inputTokens: 300, outputTokens: 20 });
}

/** Each helper looks once with a screenshot, then reports. */
const helperModel: LlmAdapter = {
  async call(req) {
    return req.messages.length > 1
      ? reply(HELPER, use("report", { status: "done", report: "4:05 PM is $12, 40 seats left." }))
      : reply(HELPER, use("observe", { includeScreenshot: true }));
  },
  async completeJson() {
    throw new Error("helpers make no JSON calls here");
  },
};

const EMPTY = new FakeStore().snapshotState();

type Mode = "on" | "off";
interface Sample {
  mode: Mode;
  taskMs: number;
  flushMs: number;
  spans: number;
  modelCalls: number;
}

async function runOnce(mode: Mode, store: FakeStore, monitor: Monitor, shots: string): Promise<Sample> {
  const gate = new DeterministicGate({ shopUrl: SHOP });
  const web = monitor.web(new FakeWebTools({ search: () => ({ results: [{ url: `${SHOP}/`, title: "Showtimes", excerpts: ["4:05 PM, $12"] }] }) }));
  const runner = new TaskRunner({
    store,
    engine: monitor.engine(engine()),
    llm: monitor.llm(lead()),
    shopUrl: SHOP,
    allowRealWeb: false,
    gate,
    webTools: web,
    helpers: new ParallelHelperRunner({ llm: monitor.llm(helperModel), gate, webTools: web, makeEngine: () => monitor.engine(engine()), screenshotDir: shots, telemetry: monitor.telemetry }),
    screenshotDir: shots,
    telemetry: monitor.telemetry,
  });
  (globalThis as { gc?: () => void }).gc?.();

  const t0 = performance.now();
  const started = await runner.submitMessage({ channel: "telegram", text: "What does the 4:05 PM show cost?" });
  await runner.waitForIdle();
  const t1 = performance.now();
  await monitor.flush();
  const t2 = performance.now();

  const taskId = (started as { taskId?: string }).taskId;
  const task = taskId ? await store.tasks.get(taskId) : null;
  const tools = taskId ? await store.toolCalls.listByTask(taskId) : [];
  const bad = tools.filter((t) => t.isError).map((t) => t.toolName);
  const names = tools.map((t) => t.toolName);
  if (task?.status !== "done" || bad.length > 0 || !names.includes("run_helpers") || !names.includes("finish")) {
    throw new Error(`MONITOR=${mode} run did not do the task: status ${task?.status}, tools ${names.join(",")}, errors ${bad.join(",") || "none"}`);
  }
  const traced = store.snapshotState().telemetry.spans.filter((s) => s.traceId === taskId);
  const spans = traced.length;
  const modelCalls = traced.filter((s) => s.kind === "llm").length;
  if ((mode === "on") !== spans > 0) throw new Error(`MONITOR=${mode} wrote ${spans} spans`);
  // The fake store scans and clones whole tables, so it slows as they grow: start each run empty.
  store.restoreState(EMPTY);
  return { mode, taskMs: t1 - t0, flushMs: t2 - t1, spans, modelCalls };
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);

/** 95% bootstrap interval of the difference of medians (on minus off), 2,000 resamples. */
function bootstrapDiff(on: number[], off: number[]): [number, number] {
  let state = 12345;
  const rand = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const pick = (xs: number[]) => xs.map(() => xs[Math.floor(rand() * xs.length)]);
  const diffs = Array.from({ length: 2_000 }, () => median(pick(on)) - median(pick(off)));
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  const n = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a whole number`);
  return n;
}

/** One process, one side: warm-up runs, then timed runs, as JSON on stdout. */
async function child(mode: Mode, runs: number, warmup: number): Promise<void> {
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-overhead-"));
  const write = process.stdout.write.bind(process.stdout);
  // The runner logs each step; keep stdout to the result.
  console.log = () => undefined;
  // One store and one monitor for the process, as in main.ts: a monitor per run would leave one
  // more AsyncLocalStorage enabled each time, and Node's promise hook walks all of them.
  const store = new FakeStore();
  const monitor = createMonitor({ env: { MONITOR: mode }, store, codeVersion: "overhead" });
  const samples: Sample[] = [];
  try {
    for (let i = 0; i < warmup + runs; i++) {
      const s = await runOnce(mode, store, monitor, shots);
      if (i >= warmup) samples.push(s);
    }
  } finally {
    await monitor.stop();
    fs.rmSync(shots, { recursive: true, force: true });
  }
  write(JSON.stringify(samples));
}

function spawnSide(mode: Mode, runs: number, warmup: number): Sample[] {
  const out = execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--child", mode, "--runs", String(runs), "--warmup", String(warmup)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 2 ** 20,
  });
  return JSON.parse(out) as Sample[];
}

async function main(): Promise<void> {
  const runs = Math.max(1, arg("--runs", 10));
  const warmup = arg("--warmup", 5);
  const childAt = process.argv.indexOf("--child");
  if (childAt >= 0) return child(process.argv[childAt + 1] === "off" ? "off" : "on", runs, warmup);
  const rounds = Math.max(1, arg("--rounds", 6));

  const samples: Sample[] = [];
  for (let r = 0; r < rounds; r++) {
    const order: Mode[] = r % 2 === 0 ? ["on", "off"] : ["off", "on"];
    for (const mode of order) samples.push(...spawnSide(mode, runs, warmup));
  }

  const on = samples.filter((s) => s.mode === "on");
  const off = samples.filter((s) => s.mode === "off");
  const ms = (x: number) => `${x.toFixed(2)} ms`;
  const row = (label: string, xs: number[]) => `${label.padEnd(22)} median ${ms(median(xs)).padStart(9)}   p90 ${ms(quantile(xs, 0.9)).padStart(9)}   range ${ms(Math.min(...xs))} to ${ms(Math.max(...xs))}`;
  const onMs = on.map((s) => s.taskMs);
  const offMs = off.map((s) => s.taskMs);
  const diff = median(onMs) - median(offMs);
  const [lo, hi] = bootstrapDiff(onMs, offMs);
  const spans = median(on.map((s) => s.spans));
  const flush = median(on.map((s) => s.flushMs));
  const calls = median(on.map((s) => s.modelCalls));
  const perSpan = (diff + flush) / spans;
  const perCall = (diff + flush) / calls;
  const short = REAL_TASK_MS["2-helper live test"];

  console.log(`CATScan overhead: ${on.length} runs per side, ${rounds} processes per side alternated, ${runs} timed runs each after ${warmup} warm-up runs.`);
  console.log(`${os.cpus().length} cores, load ${os.loadavg()[0].toFixed(2)}, node ${process.version}, gc between runs: ${process.execArgv.includes("--expose-gc") ? "yes" : "no"}.`);
  console.log(`The task: web_search, 2 helpers that each look with a screenshot, 2 looks, a click, a cited finish and the finish check: ${calls} model calls, ${spans} spans when on.\n`);
  console.log(row("task, MONITOR=off", offMs));
  console.log(row("task, monitoring on", onMs));
  console.log(row("recorder flush", on.map((s) => s.flushMs)));
  console.log(`\nDifference of medians: ${ms(diff)} per task (95% bootstrap interval ${ms(lo)} to ${ms(hi)}), ${((diff / median(offMs)) * 100).toFixed(0)}% of the fake task.`);
  console.log(`With the flush: ${ms(diff + flush)} per task, ${ms(perSpan)} per span, ${ms(perCall)} per model call.`);
  console.log(`\nThe model, browser and store are fakes that answer at once, so that percentage compares CATScan with the agent's own`);
  console.log(`work only. It is an upper bound in relative terms: a real task waits seconds on every model call and page.`);
  for (const [label, real] of Object.entries(REAL_TASK_MS)) {
    console.log(`  Against a ${(real / 1000).toFixed(0)} s task (${label}): ${(((diff + flush) / real) * 100).toFixed(3)}% for these ${spans} spans.`);
  }
  console.log(`A real task makes more model calls and spans. 1% of a ${short / 1000} s task is ${Math.floor((short * 0.01) / perCall)} model calls at ${ms(perCall)} each, or ${Math.floor((short * 0.01) / perSpan)} spans at ${ms(perSpan)} each.`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`monitor-overhead failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
