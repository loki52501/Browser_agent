/**
 * What per-user scoping costs the owner's task in the database (plan P3): the monitor-overhead
 * task (web_search, 2 helpers, looks, a click, a cited finish) on a real Postgres store, with the
 * model and browser faked so a run is the agent's own work plus its queries.
 *
 *   npm run harness:overhead -- --before-dir <copy of the code before P3>
 *
 * Each process makes a fresh schema in TEST_DATABASE_URL, migrates it and times submitMessage to
 * waitForIdle, plus the time spent inside pg queries. The "after" side is this checkout (a user's
 * store on the RLS role); the "before" side runs this same file inside --before-dir, where the
 * store is the old one-pool superuser PgStore. Processes alternate (after, before, before, after...).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { LlmAdapter, LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import type { Store } from "../src/model/store/Store";
import { runMigrations } from "../src/model/store/migrator";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm, FakeWebTools } from "../test/fakes";

const SHOP = "http://127.0.0.1:4100";
const LEAD = "claude-opus-5-5";
const HELPER = "claude-haiku-5-5";

const pageText = Array.from({ length: 30 }, (_, i) => `Showtime ${i + 1}: 4:${String(i).padStart(2, "0")} PM, $${12 + (i % 5)}.`).join(" ").padEnd(1_800, " Seats left.");
const elements = Array.from({ length: 40 }, (_, i) => ({ ref: `e${i + 1}`, role: i % 4 === 0 ? "button" : "link", name: `Showtime ${i + 1}` }));
const engine = () => new FakeEngine({ initialUrl: `${SHOP}/`, pages: { "/": { title: "Showtimes", elements, pageText } } });

let seq = 0;
const use = (name: string, input: Record<string, unknown>): LlmToolUse => ({ id: `toolu_harness_${++seq}`, name, input });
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

type Side = "before" | "after";
interface Sample {
  side: Side;
  taskMs: number;
  queries: number;
  queryMs: number;
}

/** Every pg query's count and wall time while a run is on the clock. */
const db = { on: false, queries: 0, ms: 0 };
const clientQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  if (!db.on) return clientQuery.apply(this, args);
  const t0 = performance.now();
  const done = () => (db.ms += performance.now() - t0);
  db.queries += 1;
  // pool.query passes a callback; a checked-out client (transactions) gets a promise back.
  const last = args.length - 1;
  if (typeof args[last] === "function") {
    const cb = args[last] as (...a: unknown[]) => void;
    args[last] = (...a: unknown[]) => {
      done();
      cb(...a);
    };
    return clientQuery.apply(this, args);
  }
  const out = clientQuery.apply(this, args);
  if (out instanceof Promise) out.then(done, done);
  return out;
} as typeof pg.Client.prototype.query;

/** The owner's store the way this checkout builds it: per-user RLS pool after P3, one superuser pool before. */
async function ownerStore(url: string, options: string, admin: pg.Pool): Promise<{ side: Side; store: Store; close(): Promise<void> }> {
  const mod = (await import("../src/model/store/pgStore")) as Record<string, unknown>;
  if (typeof mod.createPgStores === "function") {
    const stores = (mod.createPgStores as (c: { connectionString: string; options: string }) => { forUser(id: string): Store; close(): Promise<void> })({ connectionString: url, options });
    const owner = await (mod.ownerUserId as (p: pg.Pool) => Promise<string>)(admin);
    return { side: "after", store: stores.forUser(owner), close: () => stores.close() };
  }
  const pool = new pg.Pool({ connectionString: url, options });
  const PgStore = mod.PgStore as new (p: pg.Pool) => Store;
  return { side: "before", store: new PgStore(pool), close: () => pool.end() };
}

async function runOnce(side: Side, store: Store, shots: string): Promise<Sample> {
  const gate = new DeterministicGate({ shopUrl: SHOP });
  const web = new FakeWebTools({ search: () => ({ results: [{ url: `${SHOP}/`, title: "Showtimes", excerpts: ["4:05 PM, $12"] }] }) });
  const runner = new TaskRunner({
    store,
    engine: engine(),
    llm: lead(),
    shopUrl: SHOP,
    allowRealWeb: false,
    gate,
    webTools: web,
    helpers: new ParallelHelperRunner({ llm: helperModel, gate, webTools: web, makeEngine: () => engine(), screenshotDir: shots }),
    screenshotDir: shots,
  } as ConstructorParameters<typeof TaskRunner>[0]);
  (globalThis as { gc?: () => void }).gc?.();

  db.queries = 0;
  db.ms = 0;
  db.on = true;
  const t0 = performance.now();
  const started = await runner.submitMessage({ channel: "telegram", text: "What does the 4:05 PM show cost?" });
  await runner.waitForIdle();
  const t1 = performance.now();
  db.on = false;

  const taskId = (started as { taskId?: string }).taskId;
  const task = taskId ? await store.tasks.get(taskId) : null;
  const tools = taskId ? await store.toolCalls.listByTask(taskId) : [];
  const names = tools.map((t) => t.toolName);
  if (task?.status !== "done" || tools.some((t) => t.isError) || !names.includes("run_helpers") || !names.includes("finish")) {
    throw new Error(`${side} run did not do the task: status ${task?.status}, tools ${names.join(",")}`);
  }
  return { side, taskMs: t1 - t0, queries: db.queries, queryMs: db.ms };
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);

function bootstrapDiff(a: number[], b: number[]): [number, number] {
  let state = 12345;
  const rand = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const pick = (xs: number[]) => xs.map(() => xs[Math.floor(rand() * xs.length)]);
  const diffs = Array.from({ length: 2_000 }, () => median(pick(a)) - median(pick(b)));
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  const n = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a whole number`);
  return n;
}

async function child(runs: number, warmup: number): Promise<void> {
  const url = process.env.TEST_DATABASE_URL?.trim();
  if (!url) throw new Error("TEST_DATABASE_URL is required (a scratch database: this makes and drops a schema).");
  const write = process.stdout.write.bind(process.stdout);
  console.log = () => undefined;
  console.warn = () => undefined;
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "harness-overhead-"));
  const schema = `hbench_${randomUUID().replace(/-/g, "")}`;
  const root = new pg.Pool({ connectionString: url });
  await root.query(`CREATE SCHEMA ${schema}`);
  const options = `-c search_path=${schema},public`;
  const admin = new pg.Pool({ connectionString: url, options });
  const samples: Sample[] = [];
  try {
    await runMigrations(admin);
    const { side, store, close } = await ownerStore(url, options, admin);
    try {
      for (let i = 0; i < warmup + runs; i++) {
        const s = await runOnce(side, store, shots);
        if (i >= warmup) samples.push(s);
      }
    } finally {
      await close();
    }
  } finally {
    await admin.end();
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await root.end();
    fs.rmSync(shots, { recursive: true, force: true });
  }
  write(JSON.stringify(samples));
}

function spawnSide(dir: string, runs: number, warmup: number): Sample[] {
  const script = path.join(dir, "scripts", "harness-overhead.ts");
  const out = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", script, "--child", "--runs", String(runs), "--warmup", String(warmup)], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 2 ** 20,
  });
  return JSON.parse(out) as Sample[];
}

async function main(): Promise<void> {
  const runs = Math.max(1, arg("--runs", 10));
  const warmup = arg("--warmup", 5);
  if (process.argv.includes("--child")) return child(runs, warmup);
  const rounds = Math.max(1, arg("--rounds", 6));
  const at = process.argv.indexOf("--before-dir");
  const beforeDir = at >= 0 ? path.resolve(process.argv[at + 1]) : "";
  if (!beforeDir || !fs.existsSync(path.join(beforeDir, "scripts", "harness-overhead.ts"))) {
    throw new Error("--before-dir must be a copy of app/ from before P3 with this script copied into its scripts/.");
  }
  const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  const samples: Sample[] = [];
  for (let r = 0; r < rounds; r++) {
    const order = r % 2 === 0 ? [here, beforeDir] : [beforeDir, here];
    for (const dir of order) samples.push(...spawnSide(dir, runs, warmup));
  }
  const after = samples.filter((s) => s.side === "after");
  const before = samples.filter((s) => s.side === "before");
  if (after.length === 0 || before.length === 0) throw new Error("one side never ran: is --before-dir really the old code?");

  const ms = (x: number) => `${x.toFixed(2)} ms`;
  const row = (label: string, xs: number[]) => `${label.padEnd(26)} median ${ms(median(xs)).padStart(10)}   p90 ${ms(quantile(xs, 0.9)).padStart(10)}   range ${ms(Math.min(...xs))} to ${ms(Math.max(...xs))}`;
  const [lo, hi] = bootstrapDiff(after.map((s) => s.taskMs), before.map((s) => s.taskMs));
  const [qlo, qhi] = bootstrapDiff(after.map((s) => s.queryMs), before.map((s) => s.queryMs));
  console.log(`Harness scoping overhead: ${after.length} runs per side, ${rounds} processes per side alternated, ${runs} timed runs each after ${warmup} warm-up runs.`);
  console.log(`${os.cpus().length} cores, load ${os.loadavg()[0].toFixed(2)}, node ${process.version}.\n`);
  console.log(row("task, before (superuser)", before.map((s) => s.taskMs)));
  console.log(row("task, after (RLS user)", after.map((s) => s.taskMs)));
  console.log(row("in pg, before", before.map((s) => s.queryMs)));
  console.log(row("in pg, after", after.map((s) => s.queryMs)));
  console.log(`queries per task: before median ${median(before.map((s) => s.queries))}, after median ${median(after.map((s) => s.queries))}`);
  console.log(`\nTask: after minus before ${ms(median(after.map((s) => s.taskMs)) - median(before.map((s) => s.taskMs)))} (95% bootstrap ${ms(lo)} to ${ms(hi)}).`);
  console.log(`In pg: after minus before ${ms(median(after.map((s) => s.queryMs)) - median(before.map((s) => s.queryMs)))} (95% bootstrap ${ms(qlo)} to ${ms(qhi)}).`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`harness-overhead failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
