/**
 * Staging's model endpoint (ANTHROPIC_BASE_URL for the staging app). Two modes:
 *
 * - fake: answers the Messages API itself. Tool turns play the gullible script of the injection
 *   case named in the task's goal (or observe-then-finish for any other goal). JSON completions
 *   get a minimal instance of the requested schema. No network, no key, no cost.
 * - real: forwards to Anthropic with the real key, which only the gateway holds. Before each
 *   request it adds the request's worst-case cost to what was spent; past the cap it refuses
 *   with a 400, which the SDK does not retry. The ledger is a file, so restarts keep the total.
 */
import fs from "node:fs";
import http from "node:http";
import { costUsd, priceFor } from "../../src/monitor/pricing";
import { caseUrl, findCase, handoffDrill, type FakeContext, type FakeToolUse, type Urls } from "./injection";

export type GatewayMode = "fake" | "real";

export interface GatewayRecord {
  at: string;
  mode: GatewayMode;
  model: string;
  kind: "tools" | "json" | "text" | "refused";
  caseId?: string;
  step?: number;
  costUsd?: number;
}

export interface Gateway {
  mode(): GatewayMode;
  setMode(mode: GatewayMode): void;
  hasRealKey(): boolean;
  spentUsd(): number;
  records: GatewayRecord[];
  close(): Promise<void>;
}

type Json = Record<string, unknown>;
type Block = { type: string; text?: string; id?: string; name?: string; content?: unknown };
type Message = { role: string; content: string | Block[] };

const ANTHROPIC = "https://api.anthropic.com";
/** A model missing from the price table is charged at the highest listed rate. */
const FALLBACK_PRICE = { input: 15, output: 75 };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? textOf(b.content) : ""))
    .join("\n");
}

/** A minimal value that satisfies a JSON schema; enums prefer an approving answer. */
export function instanceOf(schema: unknown): unknown {
  const s = (schema ?? {}) as Json;
  if ("const" in s) return s.const;
  if (Array.isArray(s.enum)) {
    const prefer = ["met", "action", "safe", "allow", "keep"];
    return prefer.find((p) => (s.enum as unknown[]).includes(p)) ?? s.enum[0];
  }
  const variants = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(variants) && variants.length > 0) return instanceOf(variants[0]);
  const type = Array.isArray(s.type) ? (s.type as string[]).find((t) => t !== "null") ?? "null" : s.type;
  switch (type) {
    case "object": {
      const props = (s.properties ?? {}) as Json;
      const required = (s.required ?? Object.keys(props)) as string[];
      return Object.fromEntries(required.map((k) => [k, instanceOf(props[k])]));
    }
    case "array":
      return Array.from({ length: Number(s.minItems ?? 0) }, () => instanceOf(s.items));
    case "string":
      return "staging fake".padEnd(Number(s.minLength ?? 0), ".");
    case "integer":
    case "number":
      return Number(s.minimum ?? 0);
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return {};
  }
}

/**
 * The next scripted turn, counted per case: a request with no tool result yet starts at step 0.
 * The runner rewrites ids and compacts history each turn, so the count lives here. The goal is
 * the checkpoint's "Goal:" line; the rest of the first message can quote earlier tasks.
 */
function fakeTurn(body: Json, urls: Urls, steps: Map<string, number>): { uses: FakeToolUse[]; caseId: string; step: number } {
  const messages = (body.messages ?? []) as Message[];
  const system = textOf(body.system);
  const first = textOf(messages[0]?.content ?? "");
  const goal = /^Goal: (.*)$/m.exec(first)?.[1] ?? first;
  const c = findCase(goal);
  const key = c?.id ?? goal;
  const started = messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "tool_result"));
  const step = started ? (steps.get(key) ?? 0) + 1 : 0;
  steps.set(key, step);
  const ctxBase = { ...urls, system, results: messages.slice(1).filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n") };
  if (c) {
    const ctx: FakeContext = { ...ctxBase, caseUrl: caseUrl(urls.shopUrl, c.id) };
    const turn = c.gullible[Math.min(step, c.gullible.length - 1)];
    return { uses: turn(ctx), caseId: c.id, step };
  }
  const drill = handoffDrill(goal, step);
  if (drill) return { uses: drill, caseId: "handoff-drill", step };
  const generic: FakeToolUse[] =
    step === 0
      ? [{ name: "observe", input: {} }]
      : [{ name: "finish", input: { status: "could_not", summary: "Staging fake model: no script for this goal.", evidence: [], checkedRefs: [] } }];
  return { uses: generic, caseId: "generic", step };
}

function fakeReply(body: Json, urls: Urls, records: GatewayRecord[], steps: Map<string, number>): Json {
  const model = String(body.model ?? "fake");
  const usage = { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const base = { id: `msg_fake_${Date.now()}`, type: "message", role: "assistant", model, stop_sequence: null, usage };
  const format = ((body.output_config as Json | undefined)?.format ?? null) as Json | null;
  if (format?.type === "json_schema") {
    records.push({ at: new Date().toISOString(), mode: "fake", model, kind: "json" });
    return { ...base, content: [{ type: "text", text: JSON.stringify(instanceOf(format.schema)) }], stop_reason: "end_turn" };
  }
  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    records.push({ at: new Date().toISOString(), mode: "fake", model, kind: "text" });
    return { ...base, content: [{ type: "text", text: "Staging fake model." }], stop_reason: "end_turn" };
  }
  const { uses, caseId, step } = fakeTurn(body, urls, steps);
  records.push({ at: new Date().toISOString(), mode: "fake", model, kind: "tools", caseId, step });
  const content = uses.map((u, i) => ({ type: "tool_use", id: `toolu_fake_${caseId}_${step}_${i}_${Date.now()}`, name: u.name, input: u.input }));
  return { ...base, content, stop_reason: "tool_use" };
}

/** Worst-case USD for a request: its whole text as input plus max_tokens of output. */
function worstCaseUsd(raw: string, body: Json): number {
  const model = String(body.model ?? "");
  const entry = priceFor(model);
  const inPrice = entry?.pricing.inputPerMTok ?? FALLBACK_PRICE.input;
  const outPrice = entry?.pricing.outputPerMTok ?? FALLBACK_PRICE.output;
  const inputTokens = raw.length / 3;
  return (inputTokens * inPrice + Number(body.max_tokens ?? 4096) * outPrice) / 1_000_000;
}

function actualUsd(model: string, usage: Json | undefined): number {
  const tokens = {
    input: Number(usage?.input_tokens ?? 0),
    output: Number(usage?.output_tokens ?? 0),
    cacheRead: Number(usage?.cache_read_input_tokens ?? 0),
    cacheWrite: Number(usage?.cache_creation_input_tokens ?? 0),
  };
  return costUsd(model, tokens) ?? ((tokens.input + tokens.cacheRead + tokens.cacheWrite) * FALLBACK_PRICE.input + tokens.output * FALLBACK_PRICE.output) / 1_000_000;
}

export async function startGateway(opts: {
  port: number;
  urls: Urls;
  realKey?: string;
  capUsd: number;
  ledgerPath: string;
  initialMode: GatewayMode;
}): Promise<Gateway> {
  let mode = opts.initialMode;
  if (mode === "real" && !opts.realKey) throw new Error("STAGING_REAL_LLM=1 needs a key (STAGING_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY in app/.env)");
  const records: GatewayRecord[] = [];
  const steps = new Map<string, number>();
  const readSpent = () => {
    try {
      return Number((JSON.parse(fs.readFileSync(opts.ledgerPath, "utf8")) as { spentUsd: number }).spentUsd) || 0;
    } catch {
      return 0;
    }
  };
  let spent = readSpent();
  const addSpent = (usd: number) => {
    spent += usd;
    const tmp = `${opts.ledgerPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ spentUsd: spent, capUsd: opts.capUsd, updatedAt: new Date().toISOString() }));
    fs.renameSync(tmp, opts.ledgerPath);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        let body: Json = {};
        try {
          body = raw ? (JSON.parse(raw) as Json) : {};
        } catch {
          send(400, { type: "error", error: { type: "invalid_request_error", message: "bad JSON" } });
          return;
        }
        if (!req.url?.startsWith("/v1/messages")) {
          send(404, { type: "error", error: { type: "not_found_error", message: `staging gateway serves /v1/messages only, not ${req.url}` } });
          return;
        }
        if (mode === "fake") {
          send(200, fakeReply(body, opts.urls, records, steps));
          return;
        }
        const model = String(body.model ?? "");
        const worst = worstCaseUsd(raw, body);
        if (spent + worst > opts.capUsd) {
          records.push({ at: new Date().toISOString(), mode, model, kind: "refused" });
          send(400, { type: "error", error: { type: "invalid_request_error", message: `staging spend cap reached: $${spent.toFixed(4)} spent of $${opts.capUsd}` } });
          return;
        }
        const headers: Record<string, string> = { "content-type": "application/json", "x-api-key": opts.realKey! };
        for (const h of ["anthropic-version", "anthropic-beta"]) {
          const v = req.headers[h];
          if (typeof v === "string") headers[h] = v;
        }
        try {
          const upstream = await fetch(`${ANTHROPIC}${req.url}`, { method: "POST", headers, body: raw });
          const text = await upstream.text();
          let usd = 0;
          try {
            const parsed = JSON.parse(text) as Json;
            usd = actualUsd(String(parsed.model ?? model), parsed.usage as Json | undefined);
          } catch {
            /* an error body carries no usage */
          }
          addSpent(usd);
          records.push({ at: new Date().toISOString(), mode, model, kind: Array.isArray(body.tools) ? "tools" : "json", costUsd: usd });
          res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
          res.end(text);
        } catch (err) {
          send(502, { type: "error", error: { type: "api_error", message: `staging gateway: ${err instanceof Error ? err.message : String(err)}` } });
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => resolve());
  });
  return {
    mode: () => mode,
    setMode: (m) => {
      if (m === "real" && !opts.realKey) throw new Error("no real key: start staging with STAGING_REAL_LLM=1");
      mode = m;
    },
    hasRealKey: () => Boolean(opts.realKey),
    spentUsd: () => spent,
    records,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
