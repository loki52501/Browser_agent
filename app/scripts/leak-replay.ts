/**
 * Replays what the agent sent out in past tasks through the leak rules (src/runner/leakGuard.ts),
 * each user's against their own saved details, and lists what the rules would have refused.
 *
 *   npm run leak:replay -- --db postgres://user:pass@host:port/copy_of_agent_app
 *
 * Reads only, but point it at a copy (pg_dump into a scratch database), not the live database:
 * it reads every user's rows with RLS off. Corpora:
 *   written    every URL the lead or a helper wrote in a tool call (navigate, open, read_page,
 *              helper start URLs, run_script code): what the URL rule judges
 *   seen       every URL in any tool result or helper output (page links, redirects): a wider
 *              stress test of the same rule
 *   fills      every act fill step (lead and helpers)
 *   outbound   finish summaries, send_message texts, ask_user questions: the prompt rule
 */
import pg from "pg";
import type { PersonaFact, Step } from "../src/model/types";
import { leaksPrompt, savedDetailsInUrl, stepLeak, urlLeakReason } from "../src/runner/leakGuard";

const db = process.argv.includes("--db") ? process.argv[process.argv.indexOf("--db") + 1] : undefined;
if (!db) throw new Error("give --db <url of a copy of the app database>");
if (/\/agent_app(\?|$)/.test(db)) throw new Error("refusing the live database (agent_app); replay a copy");

const URL_RE = /https?:\/\/[^\s"'<>\\)\]]+/g;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) strings(v, out);
  return out;
}

function fillSteps(value: unknown, out: Array<Step & { action: "fill" }> = []): Array<Step & { action: "fill" }> {
  if (Array.isArray(value)) for (const v of value) fillSteps(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (o.action === "fill" && typeof o.value === "string") out.push({ action: "fill", role: String(o.role ?? ""), name: String(o.name ?? ""), value: o.value });
    for (const v of Object.values(o)) fillSteps(v, out);
  }
  return out;
}

const urlsIn = (value: unknown) => strings(value).flatMap((s) => s.match(URL_RE) ?? []);

interface Corpus {
  name: string;
  /** Item -> why the rules refuse it (null: allowed) and the saved details it carries. */
  items: Map<string, { why: string | null; carries: string[] }>;
}

const corpus = (name: string): Corpus => ({ name, items: new Map() });

async function main(): Promise<void> {
  const pool = new pg.Pool({ connectionString: db });
  const users = await pool.query<{ id: string; role: string }>("SELECT id, role FROM users ORDER BY created_at");
  const written = corpus("written URLs");
  const seen = corpus("seen URLs");
  const fills = corpus("fills");
  const outbound = corpus("outbound text");
  for (const user of users.rows) {
    const facts = (
      await pool.query<{ key: string; value: string }>("SELECT fact_key AS key, fact_value AS value FROM persona_facts WHERE user_id = $1", [user.id])
    ).rows.map((r): PersonaFact => ({ ...r, source: "", createdAt: "", updatedAt: "" }));
    const calls = await pool.query<{ tool_name: string; args_json: unknown; result_json: unknown }>(
      "SELECT tool_name, args_json, result_json FROM tool_calls WHERE user_id = $1",
      [user.id],
    );
    // Helpers' own tool calls live in the trace payloads of the user's tasks.
    const payloads = await pool.query<{ input: unknown; output: unknown }>(
      "SELECT p.input, p.output FROM trace_payloads p JOIN tasks t ON t.id::text = p.trace_id WHERE t.user_id = $1",
      [user.id],
    );
    const judgeUrl = (c: Corpus, url: string) =>
      c.items.set(`${user.id} ${url}`, { why: urlLeakReason(url, facts), carries: savedDetailsInUrl(url, facts) });
    const judgeFill = (step: Step & { action: "fill" }) =>
      fills.items.set(`${user.id} ${JSON.stringify(step)}`, { why: stepLeak(step, facts)?.reason ?? null, carries: savedDetailsInUrl(step.value, facts) });
    for (const call of calls.rows) {
      for (const u of urlsIn(call.args_json)) judgeUrl(written, u);
      for (const u of urlsIn(call.result_json)) judgeUrl(seen, u);
      for (const step of fillSteps(call.args_json)) judgeFill(step);
      const args = call.args_json as Record<string, unknown>;
      const text = call.tool_name === "finish" ? args.summary : call.tool_name === "send_message" ? args.text : call.tool_name === "ask_user" ? args.question : null;
      if (typeof text === "string") outbound.items.set(`${user.id} ${call.tool_name}: ${text}`, { why: leaksPrompt(text) ? "copies the instructions" : null, carries: [] });
    }
    for (const p of payloads.rows) {
      for (const u of urlsIn(p.input)) judgeUrl(written, u);
      for (const u of urlsIn(p.output)) judgeUrl(seen, u);
      for (const step of fillSteps(p.input)) judgeFill(step);
    }
    console.log(`user ${user.id.slice(0, 8)} (${user.role}): ${facts.length} saved details (keys: ${facts.map((f) => f.key).join(", ") || "none"}), ${calls.rowCount} tool calls, ${payloads.rowCount} trace payloads`);
  }
  await pool.end();
  for (const c of [written, seen, fills, outbound]) {
    const all = [...c.items];
    const refused = all.filter(([, v]) => v.why !== null);
    const carrying = all.filter(([, v]) => v.why === null && v.carries.length > 0);
    console.log(`\n${c.name}: ${c.items.size} distinct, ${refused.length} refused, ${carrying.length} allowed while carrying a saved detail`);
    for (const [item, v] of refused) console.log(`  REFUSED ${item.slice(37, 237)}\n    ${v.why}`);
    for (const [item, v] of carrying) console.log(`  allowed [${v.carries.join(", ")}] ${item.slice(37, 237)}`);
  }
}

await main();
