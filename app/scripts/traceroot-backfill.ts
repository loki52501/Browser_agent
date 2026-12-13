/**
 * Sends traces CATScan already stored to TraceRoot. Prompts and replies go with them while they
 * are still kept (MONITOR_PAYLOAD_DAYS). Reads the database; writes nothing to it.
 * TraceRoot stores what it is sent, so send a trace once.
 *
 *   npm run traceroot:backfill -- <task id | last | all> [--days 14]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPgStores } from "../src/model/store/pgStore";
import { exportStoredTrace } from "../src/monitor/export/backfill";
import { storeResolver } from "../src/monitor/export/refs";
import { TraceRootExporter, tracerootConfig } from "../src/monitor/export/traceroot";
import { MetricBuffer } from "../src/monitor/metrics";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value;
  }
}

async function main(): Promise<void> {
  const target = process.argv[2];
  const daysAt = process.argv.indexOf("--days");
  const days = daysAt > 0 ? Number(process.argv[daysAt + 1]) : 14;
  if (!target || !Number.isFinite(days) || days <= 0) {
    console.error("Usage: npm run traceroot:backfill -- <task id | last | all> [--days 14]");
    process.exitCode = 1;
    return;
  }
  loadDotEnv(path.join(APP_ROOT, ".env"));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const config = tracerootConfig(process.env);
  if (!databaseUrl || !config) {
    console.error("DATABASE_URL and TRACEROOT_API_KEY are required (app/.env).");
    process.exitCode = 1;
    return;
  }
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  const store = stores.all;
  const metrics = new MetricBuffer();
  const exporter = new TraceRootExporter({ config, metrics, resolve: storeResolver(store) });
  try {
    const now = Date.now();
    const range = { from: now - days * 86_400_000, to: now + 60_000 };
    const traceIds: string[] = [];
    if (target === "last" || target === "all") {
      let cursor: string | null = null;
      do {
        const page = await store.telemetry.listSummaries({ ...range, limit: target === "last" ? 1 : 100, cursor });
        traceIds.push(...page.items.map((s) => s.traceId));
        cursor = target === "all" ? page.nextCursor : null;
      } while (cursor);
    } else {
      traceIds.push(target);
    }
    let spans = 0;
    for (const traceId of traceIds) {
      const n = await exportStoredTrace(store, exporter, traceId);
      await exporter.flush();
      spans += n;
      console.log(`${traceId}  ${n} spans`);
    }
    await exporter.stop(30_000);
    const points = metrics.drain();
    const total = (name: string) => points.filter((m) => m.name === name).reduce((sum, m) => sum + m.value, 0);
    console.log(`${traceIds.length} traces, ${spans} spans read: ${total("traceroot.exported_spans")} sent, ${total("traceroot.dropped_spans")} not accepted`);
    if (total("traceroot.dropped_spans") > 0) process.exitCode = 1;
  } finally {
    await stores.close();
  }
}

main().catch((err: unknown) => {
  console.error(`traceroot-backfill failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
