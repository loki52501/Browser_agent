import http from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Store } from "../src/model/store/Store";
import type { SpanRecord, TraceSummary } from "../src/model/telemetry";
import { exportStoredTrace } from "../src/monitor/export/backfill";
import { storeResolver } from "../src/monitor/export/refs";
import { otelSpanId, otelTraceId, toOtelSpan, TraceRootExporter, tracerootConfig, type OtelSpan } from "../src/monitor/export/traceroot";
import { MetricBuffer } from "../src/monitor/metrics";
import { describeAction, describeResult, describeStep } from "../src/monitor/taps/engine";
import { memoryTracer } from "./monitorHarness";

const TRACE = "0b0e7c1e-58a4-4a5e-9d0c-3f2a1b6c7d8e";

function record(over: Partial<SpanRecord>): SpanRecord {
  return {
    spanId: "11111111-1111-4111-8111-111111111111",
    traceId: TRACE,
    userId: null,
    parentSpanId: null,
    kind: "tool",
    layer: "tools",
    name: "browser_act",
    agent: "lead",
    phase: "answer",
    status: "ok",
    error: null,
    startedAt: 1_765_000_000_123,
    durationMs: 250,
    selfMs: 250,
    model: null,
    providerId: null,
    tokens: null,
    costUsd: null,
    site: null,
    ref: null,
    attrs: {},
    hasPayload: false,
    ...over,
  };
}

const CTX = { resource: { attributes: { "service.name": "test" } }, environment: null, gitRepo: null };
const CONFIG = { apiKey: "tr-test", hostUrl: "http://127.0.0.1:1", environment: null, gitRepo: null };

describe("tracerootConfig", () => {
  it("is off without a key and when TRACEROOT_ENABLED=false", () => {
    expect(tracerootConfig({})).toBeNull();
    expect(tracerootConfig({ TRACEROOT_API_KEY: "tr-1", TRACEROOT_ENABLED: "false" })).toBeNull();
    expect(tracerootConfig({ TRACEROOT_API_KEY: " tr-1 ", TRACEROOT_HOST_URL: "https://tr.example/" })).toEqual({
      apiKey: "tr-1",
      hostUrl: "https://tr.example",
      environment: null,
      gitRepo: null,
    });
  });
});

describe("toOtelSpan", () => {
  it("keeps the task id as the trace id and links a span to its parent", () => {
    const parent = "22222222-2222-4222-8222-222222222222";
    const span = toOtelSpan(record({ parentSpanId: parent }), null, CTX);
    expect(span.spanContext().traceId).toBe(TRACE.replace(/-/g, ""));
    expect(span.spanContext().spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.parentSpanContext?.spanId).toBe(otelSpanId(parent));
    expect(otelTraceId("not-a-uuid")).toMatch(/^[0-9a-f]{32}$/);
    expect(span.startTime).toEqual([1_765_000_000, 123_000_000]);
    expect(span.endTime).toEqual([1_765_000_000, 373_000_000]);
  });

  it("writes a model call with its prompt, reply, tokens and cost", () => {
    const span = toOtelSpan(
      record({ kind: "llm", layer: "ai", name: "loop", model: "claude-opus-5-5", tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 50 }, costUsd: 0.0123, attrs: { stopReason: "tool_use" } }),
      { input: { messages: [{ role: "user", content: "hi" }] }, output: [{ type: "text", text: "hello" }], approxBytes: 10, shared: { system: [{ text: "be brief" }], tools: [{ name: "browser_act", description: "long" }] } },
      CTX,
    );
    const a = span.attributes;
    expect(span.name).toBe("llm loop");
    expect(a["openinference.span.kind"]).toBe("LLM");
    expect(a["traceroot.span.type"]).toBe("llm");
    expect(a["llm.model_name"]).toBe("claude-opus-5-5");
    expect(a["llm.token_count.prompt"]).toBe(1050);
    expect(a["llm.token_count.completion"]).toBe(20);
    expect(a["llm.token_count.total"]).toBe(1070);
    expect(a["llm.token_count.prompt_details.cache_read"]).toBe(900);
    expect(a["llm.token_count.prompt_details.cache_write"]).toBe(50);
    expect(a["llm.cost.total"]).toBe(0.0123);
    expect(JSON.parse(a["input.value"] as string)).toEqual({ system: [{ text: "be brief" }], tools: ["browser_act"], messages: [{ role: "user", content: "hi" }] });
    expect(JSON.parse(a["output.value"] as string)).toEqual([{ type: "text", text: "hello" }]);
    expect(JSON.parse(a["traceroot.span.metadata"] as string)).toMatchObject({ stopReason: "tool_use" });
  });

  it("writes a browser command with its action and result, and a failed span as an error", () => {
    const span = toOtelSpan(
      record({ kind: "engine", name: "act", site: "shop.test", status: "stalled", attrs: { action: { count: 1, steps: [{ action: "click", role: "button", name: "Buy" }] }, result: { failed: 0 }, events: [{ name: "new_tab", at: 1_765_000_000_200, decision: "drive" }] } }),
      null,
      { ...CTX, path: { names: ["buy socks", "turn 1"], ids: ["aa", "bb"] } },
    );
    expect(span.name).toBe("browser.act");
    expect(span.attributes["openinference.span.kind"]).toBe("TOOL");
    expect(span.attributes["tool.name"]).toBe("browser.act");
    expect(span.attributes["catscan.site"]).toBe("shop.test");
    expect(JSON.parse(span.attributes["input.value"] as string).steps[0]).toEqual({ action: "click", role: "button", name: "Buy" });
    expect(span.attributes["output.value"]).toBe('{"failed":0}');
    expect(span.attributes["traceroot.span.path"]).toEqual(["buy socks", "turn 1", "browser.act"]);
    expect(span.status).toEqual({ code: 2, message: "stalled" });
    expect(span.events).toEqual([{ name: "new_tab", time: [1_765_000_000, 200_000_000], attributes: { decision: "drive" } }]);
    expect(JSON.parse(span.attributes["traceroot.span.metadata"] as string)).not.toHaveProperty("action");
  });

  it("names the trace by the task's goal", () => {
    const span = toOtelSpan(record({ kind: "task", layer: "runner", name: "buy socks", attrs: { codeVersion: "abc1234", settingsHash: "h", settings: { big: true } } }), null, { ...CTX, gitRepo: "o/r" });
    expect(span.name).toBe("buy socks");
    expect(span.attributes["openinference.span.kind"]).toBe("AGENT");
    expect(span.attributes["input.value"]).toBe("buy socks");
    expect(span.attributes["traceroot.git.repo"]).toBe("o/r");
    expect(span.attributes["traceroot.git.ref"]).toBe("abc1234");
  });
});

describe("TraceRootExporter", () => {
  it("sends finished spans in batches, with each span's ancestors named", async () => {
    const sent: OtelSpan[][] = [];
    const metrics = new MetricBuffer();
    const exporter = new TraceRootExporter({ config: CONFIG, metrics, batchSpans: 2, flushMs: 60_000, send: async (spans) => void sent.push(spans) });
    const root = record({ spanId: "a", kind: "task", name: "goal" });
    const turn = record({ spanId: "b", parentSpanId: "a", kind: "turn", name: "turn 1" });
    exporter.started(root);
    exporter.started(turn);
    exporter.push(record({ spanId: "c", parentSpanId: "b", kind: "engine", name: "open" }), null);
    exporter.push(turn, null);
    exporter.push(root, null);
    await exporter.flush();
    expect(sent.map((b) => b.length)).toEqual([2, 1]);
    expect(sent[0]![0]!.attributes["traceroot.span.path"]).toEqual(["goal", "turn 1", "browser.open"]);
    expect(sent[1]![0]!.attributes["traceroot.span.path"]).toEqual(["goal"]);
    expect(metrics.drain().find((m) => m.name === "traceroot.exported_spans")?.value).toBe(3);
  });

  it("drops a refused batch and counts it, without throwing", async () => {
    const metrics = new MetricBuffer();
    const exporter = new TraceRootExporter({ config: CONFIG, metrics, send: async () => Promise.reject(new Error("401")) });
    exporter.push(record({}), null);
    await exporter.flush();
    expect(exporter.queued).toBe(0);
    const points = metrics.drain();
    expect(points.find((m) => m.name === "traceroot.export_errors")?.value).toBe(1);
    expect(points.find((m) => m.name === "traceroot.dropped_spans")?.value).toBe(1);
  });

  it("posts OTLP protobuf with the key as a bearer token", async () => {
    const requests: Array<{ url: string; auth: string; type: string; body: Buffer }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        requests.push({ url: req.url ?? "", auth: String(req.headers.authorization), type: String(req.headers["content-type"]), body: req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw });
        res.writeHead(200, { "content-type": "application/x-protobuf" }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const metrics = new MetricBuffer();
      const exporter = new TraceRootExporter({ config: { ...CONFIG, hostUrl: `http://127.0.0.1:${port}` }, metrics });
      exporter.push(record({ kind: "engine", name: "open", attrs: { action: { url: "https://shop.test/cart" } } }), null);
      await exporter.stop();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("/api/v1/public/traces");
      expect(requests[0]!.auth).toBe("Bearer tr-test");
      expect(requests[0]!.type).toBe("application/x-protobuf");
      const text = requests[0]!.body.toString("latin1");
      expect(text).toContain("browser.open");
      expect(text).toContain("https://shop.test/cart");
      expect(metrics.drain().find((m) => m.name === "traceroot.exported_spans")?.value).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("what CATScan reads from the app's rows", () => {
  const summary = { traceId: TRACE, status: "done", channel: "telegram", wallMs: 9000, workMs: 8000, queueMs: 10, ownerWaitMs: 0, firstUpdateMs: null, answerMs: 8500, layerMs: {}, llmCalls: 3, toolCalls: 2, toolErrors: 0, turns: 2, helpers: 0, scripts: 0, gateBlocks: 0, approvals: 0, handoffs: 0, costUsd: 0.02, afterAnswerCostUsd: 0.001 } as unknown as TraceSummary;

  it("sends a tool call with its arguments and result, and the task with its outcome and totals", async () => {
    const sent: OtelSpan[] = [];
    const exporter = new TraceRootExporter({
      config: CONFIG,
      metrics: new MetricBuffer(),
      send: async (spans) => void sent.push(...spans),
      resolve: async (span) =>
        span.kind === "task"
          ? { input: "buy socks", output: "Bought: 2 pairs.", metadata: { taskStatus: "done", channel: "telegram" } }
          : span.ref?.table === "tool_calls"
            ? { input: { url: "https://shop.test" }, output: "opened", metadata: { isError: false } }
            : null,
    });
    const root = record({ spanId: "a", kind: "task", name: "buy socks" });
    exporter.started(root);
    exporter.push(record({ spanId: "b", parentSpanId: "a", ref: { table: "tool_calls", id: "t1" } }), null);
    exporter.push(root, null);
    await new Promise((r) => setTimeout(r, 10));
    expect(exporter.queued).toBe(1);
    exporter.summarized(summary);
    await exporter.flush();
    const [tool, task] = sent;
    expect(tool!.attributes["input.value"]).toBe('{"url":"https://shop.test"}');
    expect(tool!.attributes["output.value"]).toBe("opened");
    expect(task!.attributes["output.value"]).toBe("Bought: 2 pairs.");
    expect(task!.attributes["catscan.task_status"]).toBe("done");
    expect(task!.attributes["traceroot.trace.tags"]).toBe('["status:done","channel:telegram"]');
    expect(JSON.parse(task!.attributes["traceroot.trace.metadata"] as string)).toMatchObject({ status: "done", turns: 2, llmCalls: 3, costUsd: 0.02 });
  });

  it("sends a root without totals when none come, and nothing resolved with payloads off", async () => {
    const sent: OtelSpan[] = [];
    const exporter = new TraceRootExporter({ config: CONFIG, metrics: new MetricBuffer(), holdRootMs: 20, flushMs: 1, payloads: "off", send: async (spans) => void sent.push(...spans), resolve: async () => ({ input: "secret", output: "secret", metadata: { taskStatus: "failed" } }) });
    exporter.push(record({ kind: "task", name: "goal" }), null);
    await new Promise((r) => setTimeout(r, 120));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attributes["output.value"]).toBeUndefined();
    expect(sent[0]!.attributes["input.value"]).toBe("goal");
    expect(sent[0]!.attributes["catscan.task_status"]).toBe("failed");
  });

  it("reads rows through the store, scrubbed", async () => {
    const store = {
      tasks: { get: async () => ({ goal: "g", summary: "done it", pendingQuestion: null, status: "done", channel: "panel", mode: "task", turnCount: 2, consecutiveFailedTurns: 0 }) },
      toolCalls: { get: async () => ({ args: { url: "https://x.test/portal/abc123" }, resultText: "key sk-abcdefghijkl", isError: true, screenshotPath: null }) },
    } as unknown as Store;
    const resolve = storeResolver(store);
    expect(await resolve(record({ kind: "task" }))).toMatchObject({ input: "g", output: "done it", metadata: { taskStatus: "done" } });
    expect(await resolve(record({ ref: { table: "tool_calls", id: "t" } }))).toEqual({ input: { url: "https://x.test/portal/…" }, output: "key sk-…", metadata: { isError: true } });
    expect(await resolve(record({}))).toBeNull();
  });

  it("sends a stored trace with its kept prompts and shared parts", async () => {
    const root = record({ spanId: "a", kind: "task", name: "goal" });
    const llm = record({ spanId: "b", parentSpanId: "a", kind: "llm", name: "loop", hasPayload: true });
    const payloads: Record<string, unknown> = {
      b: { input: { messages: ["hi"], system: { blob: "sha256:s" } }, output: ["yo"], inputBytes: 1, outputBytes: 1 },
      "sha256:s": { input: [{ text: "be brief" }], output: null, inputBytes: 1, outputBytes: 0 },
    };
    const store = { telemetry: { listSpans: async () => [root, llm], getPayload: async (id: string) => payloads[id] ?? null, getSummary: async () => summary } } as unknown as Store;
    const sent: OtelSpan[] = [];
    const exporter = new TraceRootExporter({ config: CONFIG, metrics: new MetricBuffer(), send: async (spans) => void sent.push(...spans) });
    expect(await exportStoredTrace(store, exporter, TRACE)).toBe(2);
    await exporter.flush();
    expect(sent.map((s) => s.name)).toEqual(["llm loop", "goal"]);
    expect(JSON.parse(sent[0]!.attributes["input.value"] as string)).toEqual({ system: [{ text: "be brief" }], messages: ["hi"] });
    expect(sent[0]!.attributes["traceroot.span.path"]).toEqual(["goal", "llm loop"]);
    expect(sent[1]!.attributes["catscan.task_status"]).toBe("done");
  });
});

describe("the browser tap's action data", () => {
  it("records what a step does, and typed text only as a length", () => {
    expect(describeStep({ action: "fill", role: "textbox", name: "Password", value: "hunter2!" })).toEqual({ action: "fill", role: "textbox", name: "Password", valueChars: 8 });
    expect(describeStep({ action: "navigate", url: "https://shop.test/reset?token=abc#x" })).toEqual({ action: "navigate", url: "https://shop.test/reset" });
    expect(describeAction("typeText", [{ action: "fill", role: "textbox", name: "Card", value: "4111" }, "4111111111111111"])).toEqual({ step: { action: "fill", role: "textbox", name: "Card", valueChars: 4 }, chars: 16 });
    expect(describeAction("insertText", ["secret"])).toEqual({ chars: 6 });
    expect(JSON.stringify(describeResult("typeText", { ok: true, readBack: "4111111111111111" }))).toBe('{"ok":true}');
  });

  it("puts a web search's queries and the pages it found on the web span, for code mode's primitives too", async () => {
    const m = memoryTracer();
    const web = m.web({
      search: async () => ({ results: [{ url: "https://bart.example/nbrk", title: "North Berkeley", excerpts: ["12:50 PM"] }] }),
      extract: async () => ({ extractId: "e", results: [{ url: "https://bart.example/nbrk", title: "North Berkeley", publishDate: null, excerpts: ["12:50 PM"], fullContent: null }], errors: [], warnings: [], usage: [] }),
      decide: async () => ({ answers: {}, citations: [] }),
    });
    await m.tracer.trace({ traceId: TRACE, name: "goal" }, async () => {
      await web.search({ queries: ["bart north berkeley red line"] });
      await web.extract({ urls: ["https://bart.example/nbrk"], objective: "weekday times", mode: { kind: "excerpts", maxChars: 2000 } });
    });
    const search = m.spans.find((s) => s.kind === "web" && s.name === "search")!;
    expect(search.attrs.action).toEqual({ queries: ["bart north berkeley red line"] });
    expect(search.attrs.result).toEqual({ pages: [{ url: "https://bart.example/nbrk", title: "North Berkeley" }] });
    const read = m.spans.find((s) => s.kind === "web" && s.name === "extract")!;
    expect(read.attrs.action).toEqual({ urls: ["https://bart.example/nbrk"], objective: "weekday times" });
    expect(read.attrs.result).toEqual({ pages: [{ url: "https://bart.example/nbrk", title: "North Berkeley", chars: 8 }] });
    const otel = toOtelSpan(search, null, CTX);
    expect(otel.name).toBe("web.search");
    expect(JSON.parse(otel.attributes["input.value"] as string)).toEqual({ queries: ["bart north berkeley red line"] });
  });

  it("puts the action and its result on the engine span", async () => {
    const m = memoryTracer();
    const fake = {
      open: async () => new Promise<void>((r) => setTimeout(r, 30)),
      act: async (steps: unknown[]) => {
        await new Promise((r) => setTimeout(r, 30));
        return steps.map((step) => ({ step, ok: true, ms: 30, changed: true }));
      },
    };
    const engine = m.engine(fake as never) as unknown as typeof fake;
    await m.tracer.trace({ traceId: TRACE, name: "goal" }, async () => {
      await engine.open();
      await engine.act([{ action: "click", role: "button", name: "Buy" }]);
    });
    const act = m.spans.find((s) => s.kind === "engine" && s.name === "act");
    expect(act?.attrs.action).toEqual({ count: 1, steps: [{ action: "click", role: "button", name: "Buy" }] });
    expect(act?.attrs.result).toEqual({ failed: 0, outcomes: [{ ok: true, ms: 30, changed: true }] });
  });
});
