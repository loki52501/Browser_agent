/**
 * CATScan on its real routers over seeded data: a throwaway Postgres schema filled by
 * seed-monitor, the app's own /monitor/api and /settings/api (wired as main.ts wires them), and
 * the web build at /monitor and /settings the way main.ts serves it. The schema is dropped on
 * exit; no other schema is written.
 *
 *   npm run monitor:live                  serve until Ctrl-C (PORT, default 5191)
 *   npm run monitor:live -- --smoke       run web/scripts/smoke.mjs --live against it, then exit
 *
 * Needs TEST_DATABASE_URL (or DATABASE_URL) and the web build (npm run build:web).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Pool } from "pg";
import type { LlmAdapter } from "../src/adapters/llm/Llm";
import type { ProviderInput } from "../src/model/providers";
import { runMigrations } from "../src/model/store/migrator";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import { createMonitor, type Monitor } from "../src/monitor";
import { createSettingsRouter } from "../src/runner/settings/router";
import { ModelSettingsService } from "../src/runner/settings/service";
import { mountWebPages } from "../src/webPages";
import { seedMonitor } from "./seed-monitor";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEAD = "claude-opus-5-5";

const caps = (tools: boolean) => ({ vision: true, tools, jsonSchema: tools, effort: false });
const noPrice = { inputPerMTok: null, outputPerMTok: null, cacheReadPerMTok: null, cacheWritePerMTok: null };

/** Providers an owner might have added, so the settings page has a model that cannot call tools. */
const PROVIDERS: ProviderInput[] = [
  {
    name: "OpenRouter",
    kind: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: [{ id: "openai/gpt-5.1", label: "GPT-5.1", contextWindow: 400_000, maxOutputTokens: 128_000, capabilities: caps(true), pricing: noPrice }],
  },
  {
    name: "Ollama local",
    kind: "openai_compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: [{ id: "gemma3:27b", label: "Gemma 3 27B", contextWindow: 128_000, maxOutputTokens: 8_192, capabilities: caps(false), pricing: noPrice }],
  },
];

/** The built-in provider's adapter: this harness makes no model calls. */
const NO_CALLS: LlmAdapter = {
  call: async () => {
    throw new Error("the live harness makes no model calls");
  },
  completeJson: async () => {
    throw new Error("the live harness makes no model calls");
  },
};

async function main(): Promise<number> {
  const url = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!url) {
    console.error("TEST_DATABASE_URL or DATABASE_URL is required.");
    return 1;
  }
  const smoke = process.argv.includes("--smoke");
  const schema = `catscan_live_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
  let server: ReturnType<express.Express["listen"]> | null = null;
  let monitor: Monitor | null = null;
  try {
    await runMigrations(pool);
    // The seeded traces are the owner's, and the harness shows the owner's monitor.
    const userId = await ownerUserId(pool);
    const store = new PgStore(pool, userId);
    const seeded = await seedMonitor(store, { traces: 120, days: 7, seed: 7, userId });
    const settings = new ModelSettingsService({
      store,
      encryptionKey: randomUUID(),
      builtin: { llm: NO_CALLS, apiKey: null, models: [LEAD, "claude-sonnet-5-5", "claude-haiku-5-5"] },
    });
    await settings.load();
    for (const p of PROVIDERS) await settings.createProvider(p);
    // After the seed, so its writes are not traced as store calls of the harness.
    monitor = createMonitor({ env: { MONITOR: "on" }, store, codeVersion: "live-harness" });

    const app = express();
    app.use("/monitor/api", monitor.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: null }));
    app.use("/settings/api", createSettingsRouter(settings, (line) => console.warn(line)));
    mountWebPages(app, (line) => console.warn(line));
    // An OpenAI-compatible endpoint that refuses every key, for "Test connection" without the internet.
    app.post("/refusing-provider/v1/chat/completions", (_req, res) => {
      res.status(401).json({ error: { message: "Incorrect API key provided", type: "invalid_request_error" } });
    });
    const port = smoke ? 0 : Number(process.env.PORT ?? 5191);
    server = app.listen(port, "127.0.0.1");
    await new Promise((r) => server!.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    console.log(`Seeded ${seeded.traces} traces (${seeded.spans} spans) into ${schema}; CATScan at ${base}/monitor`);

    if (smoke) {
      const child = spawn(process.execPath, [path.join(APP_ROOT, "web/scripts/smoke.mjs"), "--live", base, "--provider-url", `${base}/refusing-provider/v1`, ...process.argv.slice(2).filter((a) => a !== "--smoke")], {
        stdio: "inherit",
      });
      return await new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
    }
    await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    return 0;
  } finally {
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    await monitor?.stop().catch(() => {});
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
    console.log(`Dropped ${schema}.`);
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`monitor-live failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
