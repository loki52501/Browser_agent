/**
 * Reruns finish checks CATScan stored (the prompt each check was sent) against the checker's
 * current system prompt, with the real model, and prints the stored verdict beside the new one.
 * The way to see what a change to the finish check does to real cases before it is deployed.
 * Reads the database; writes nothing. Each check is one small model call (about 1 cent on Opus).
 *
 *   npm run finish:replay -- [--claimed could_not|done] [--limit 20]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AnthropicLlm } from "../src/adapters/llm/anthropic";
import { createPgStores } from "../src/model/store/pgStore";
import { COMPLETION_VERDICT_SCHEMA, SECOND_OPINION_SYSTEM } from "../src/runner/completion";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
}

interface Verdict {
  verdict: string;
  reason: string;
}

async function main(): Promise<void> {
  loadDotEnv(path.join(process.env.ENV_DIR ?? APP_ROOT, ".env"));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const only = arg("--claimed");
  const limit = Number(arg("--limit") ?? 50);
  const days = Number(arg("--days") ?? 14);
  if (!databaseUrl || !apiKey) {
    console.error("DATABASE_URL and ANTHROPIC_API_KEY are required (app/.env).");
    process.exitCode = 1;
    return;
  }
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  try {
    const store = stores.all;
    const now = Date.now();
    const spans = (await store.telemetry.querySpans({ from: now - days * 86_400_000, to: now + 60_000, kinds: ["llm"], limit: 200_000 })).filter(
      (s) => s.name === "completion_check" && s.hasPayload && (s.model ?? "").startsWith("claude-"),
    );
    const changes: Record<string, number> = {};
    let ran = 0;
    for (const span of spans) {
      if (ran >= limit) break;
      const payload = await store.telemetry.getPayload(span.spanId);
      const prompt = (payload?.input as { prompt?: unknown } | null)?.prompt;
      const before = payload?.output as Verdict | null;
      if (typeof prompt !== "string" || !before?.verdict) continue;
      const claimed = /^Claimed status: (\w+)/.exec(prompt)?.[1] ?? "?";
      if (only && claimed !== only) continue;
      ran += 1;
      const llm = new AnthropicLlm({ apiKey, model: span.model! });
      const res = await llm.completeJson<Verdict>({
        purpose: "completion_check",
        model: span.model!,
        system: SECOND_OPINION_SYSTEM,
        prompt,
        schemaName: "CompletionVerdict",
        schema: COMPLETION_VERDICT_SCHEMA,
        effort: "low",
        maxTokens: 512,
      });
      const key = `${claimed}: ${before.verdict} -> ${res.data.verdict}`;
      changes[key] = (changes[key] ?? 0) + 1;
      const at = new Date(span.startedAt).toISOString().slice(5, 16).replace("T", " ");
      console.log(`${at}  ${span.traceId.slice(0, 8)}  ${claimed.padEnd(9)} ${before.verdict.padEnd(11)} -> ${res.data.verdict.padEnd(11)} ${res.data.reason.replace(/\s+/g, " ").slice(0, 150)}`);
    }
    console.log("");
    for (const [key, n] of Object.entries(changes).sort()) console.log(`${String(n).padStart(3)}  ${key}`);
    console.log(`${ran} stored checks replayed.`);
  } finally {
    await stores.close();
  }
}

main().catch((err: unknown) => {
  console.error(`finish-check-replay failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
