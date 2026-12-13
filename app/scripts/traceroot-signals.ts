/**
 * The work list TraceRoot's detectors and loops produce: each open signal, the findings behind
 * it, and the task each finding is about (goal and how it ended, from this app's database).
 * A trace id there is a task id here, so `npm run monitor:report -- <task id>` shows the run.
 * Reads TraceRoot and the database; writes to neither.
 *
 *   npm run traceroot:signals -- [--all]      (--all: resolved and dismissed signals too)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPgStores } from "../src/model/store/pgStore";
import { tracerootConfig } from "../src/monitor/export/traceroot";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
}

interface Signal {
  signal_id: string;
  title: string;
  status: string;
  hit_count: number;
  detector_name?: string | null;
  last_seen_at?: string;
  recent_hits?: Array<{ trace_id: string; finding_id: string | null }>;
}

interface Finding {
  finding_id: string;
  trace_id: string;
  summary: string;
}

/** A TraceRoot trace id (32 hex digits) as the task id it was sent from. */
export function taskIdOf(traceId: string): string {
  return /^[0-9a-f]{32}$/.test(traceId) ? traceId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") : traceId;
}

async function main(): Promise<void> {
  loadDotEnv(path.join(APP_ROOT, ".env"));
  const config = tracerootConfig(process.env);
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!config || !databaseUrl) {
    console.error("TRACEROOT_API_KEY and DATABASE_URL are required (app/.env).");
    process.exitCode = 1;
    return;
  }
  const get = async <T>(pathAndQuery: string): Promise<T> => {
    const res = await fetch(`${config.hostUrl}/api/v1/public/${pathAndQuery}`, { headers: { Authorization: `Bearer ${config.apiKey}` } });
    if (!res.ok) throw new Error(`TraceRoot answered ${res.status} for ${pathAndQuery.split("?")[0]}`);
    return (await res.json()) as T;
  };
  const all = process.argv.includes("--all");
  const signals = (await get<{ data: Signal[] }>("signals?limit=50")).data.filter((s) => all || s.status === "open");
  if (signals.length === 0) {
    console.log(all ? "No signals." : "No open signals.");
    return;
  }
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  try {
    for (const listed of signals.sort((a, b) => b.hit_count - a.hit_count)) {
      const signal = await get<Signal>(`signals/${listed.signal_id}`);
      console.log(`\n[${signal.status}] ${signal.title}`);
      console.log(`  ${signal.detector_name ?? "loop"}, ${signal.hit_count} ${signal.hit_count === 1 ? "trace" : "traces"}, last seen ${signal.last_seen_at?.slice(0, 16).replace("T", " ") ?? "?"}`);
      for (const hit of signal.recent_hits ?? []) {
        const taskId = taskIdOf(hit.trace_id);
        const task = await stores.all.tasks.get(taskId).catch(() => null);
        const finding = hit.finding_id ? await get<Finding>(`detectors/findings/${hit.finding_id}`).catch(() => null) : null;
        console.log(`  - task ${taskId}${task ? ` (${task.status}, ${task.turnCount} turns): ${task.goal.replace(/\s+/g, " ").slice(0, 110)}` : " (not in this database)"}`);
        if (finding?.summary) console.log(`    ${finding.summary.replace(/\s+/g, " ")}`);
      }
    }
  } finally {
    await stores.close();
  }
}

const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(`traceroot-signals failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
