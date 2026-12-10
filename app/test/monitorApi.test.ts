import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedMonitor } from "../scripts/seed-monitor";
import type { SpanRecord, TraceSummary } from "../src/model/telemetry";
import type {
  ChannelPathsResponse,
  ChannelsResponse,
  GateResponse,
  HelpersResponse,
  LiveEvent,
  ModelsResponse,
  OverviewResponse,
  ScriptDetailResponse,
  ScriptsResponse,
  SpanDetailResponse,
  StoreResponse,
  SystemResponse,
  ToolSitesResponse,
  ToolsResponse,
  TraceDetailResponse,
  TracesResponse,
} from "../src/monitor/api";
import { createMonitor, rolesFromSettings } from "../src/monitor";
import { createMonitorRouter } from "../src/monitor/http/router";
import { LiveHub } from "../src/monitor/liveHub";
import { FAKE_USER_ID, FakeStore } from "./fakes";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.UTC(2026, 11, 8, 12, 0);
const DAY = 86_400_000;
const WEEK = { from: NOW - 7 * DAY, to: NOW };

const store = new FakeStore();
const hub = new LiveHub();
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "catscan-shots-"));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "catscan-outside-"));
let base = "";
let server: ReturnType<express.Express["listen"]>;
let traceIds: string[] = [];

async function get<T>(route: string, query: Record<string, string | number> = {}): Promise<T> {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const res = await fetch(`${base}${route}${qs ? `?${qs}` : ""}`);
  expect(res.status, `${route} ${await res.clone().text()}`).toBe(200);
  return (await res.json()) as T;
}

async function status(route: string): Promise<number> {
  return (await fetch(`${base}${route}`)).status;
}

beforeAll(async () => {
  traceIds = (await seedMonitor(store, { traces: 40, days: 7, seed: 3, now: NOW, userId: FAKE_USER_ID })).traceIds;
  fs.writeFileSync(path.join(shots, "t1-look.png"), Buffer.from("iVBORw0KGgo=", "base64"));
  fs.writeFileSync(path.join(outside, "secret.png"), Buffer.from("x"));
  fs.symlinkSync(path.join(outside, "secret.png"), path.join(shots, "link.png"));
  const app = express();
  app.use(
    "/monitor/api",
    createMonitorRouter({
      store,
      hub,
      codeVersion: "fd994c9",
      startedAt: NOW - 3_600_000,
      monitor: { mode: "on", payloads: "full", payloadDays: 14, spanDays: 180 },
      screenshotDir: shots,
      status: async () => ({ activeTaskId: null, queuedCount: 2 }),
      roles: () => rolesFromSettings({ plannerModel: "claude-opus-5-5", helperModel: "claude-haiku-5-5", seekModel: "claude-haiku-5-5" }),
      recorder: () => ({ queued: 0, dropped: 0 }),
      now: () => NOW,
    })
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(shots, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const allSpans = () => store.snapshotState().telemetry.spans.filter((s) => s.startedAt >= WEEK.from && s.startedAt < WEEK.to);
const allSummaries = () => store.snapshotState().telemetry.summaries.filter((s) => s.startedAt >= WEEK.from && s.startedAt < WEEK.to);

describe("the CATScan read API on seeded data", () => {
  it("overview: requests, cost and layers add up to the summaries and spans of the range", async () => {
    const o = await get<OverviewResponse>("/monitor/api/overview", WEEK);
    const summaries = allSummaries();
    expect(o.requests).toBe(summaries.length);
    expect(o.costUsd).toBeCloseTo(summaries.reduce((n, s) => n + s.costUsd + s.afterAnswerCostUsd, 0), 8);
    expect(o.layers.map((l) => l.layer)).toEqual(["channel", "ai", "tools", "store"]);
    expect(o.layers.find((l) => l.layer === "ai")!.calls).toBe(allSpans().filter((s) => s.kind === "llm").length);
    expect(o.series.requests.reduce((n, b) => n + b.value, 0)).toBe(summaries.length);
    expect(o.costliestRoles.map((r) => r.role)).toEqual(expect.arrayContaining(["orchestrator", "helper", "checker", "memory"]));
    expect(o.live).toEqual({ activeTraceId: null, queued: 2 });
    // The default range is the last 24 hours.
    const day = await get<OverviewResponse>("/monitor/api/overview");
    expect(day.range).toEqual({ from: NOW - DAY, to: NOW });
    expect(day.requests).toBeGreaterThan(0);
    expect(day.requests).toBeLessThan(o.requests);
  });

  it("traces: pages through every request, filters, and groups by code version", async () => {
    const seen: TraceSummary[] = [];
    let cursor: string | null = null;
    do {
      const page: TracesResponse = await get<TracesResponse>("/monitor/api/traces", { ...WEEK, limit: 7, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.map((s) => s.traceId).sort()).toEqual(allSummaries().map((s) => s.traceId).sort());
    expect(seen.map((s) => s.startedAt)).toEqual([...seen.map((s) => s.startedAt)].sort((a, b) => b - a));

    const phone = await get<TracesResponse>("/monitor/api/traces", { ...WEEK, channel: "phone", limit: 500 });
    expect(phone.items.every((s) => s.channel === "phone")).toBe(true);
    const grouped = await get<TracesResponse>("/monitor/api/traces", { ...WEEK, groupBy: "codeVersion" });
    expect(grouped.groups!.map((g) => g.key).sort()).toEqual(["72afffc", "fd994c9"]);
    expect(grouped.groups!.reduce((n, g) => n + g.requests, 0)).toBe(allSummaries().length);
  });

  it("traces/:id and spans/:id: one request as a tree, a model call with its prompt, a tool with its row", async () => {
    const id = allSummaries()[0].traceId;
    const detail = await get<TraceDetailResponse>(`/monitor/api/traces/${id}`);
    expect(detail.summary.traceId).toBe(id);
    expect(detail.spans.length).toBe(store.snapshotState().telemetry.spans.filter((s) => s.traceId === id).length);
    expect(detail.live).toBe(false);

    const loop = detail.spans.find((s) => s.kind === "llm" && s.name === "loop" && s.hasPayload)!;
    const llm = await get<SpanDetailResponse>(`/monitor/api/spans/${loop.spanId}`);
    expect(llm.payload?.output).toEqual([{ type: "text", text: "Looking" }]);
    expect(llm.referenced?.output).toBe("Seeded reply.");

    const tool = detail.spans.find((s) => s.kind === "tool" && s.ref?.table === "tool_calls")!;
    const toolDetail = await get<SpanDetailResponse>(`/monitor/api/spans/${tool.spanId}`);
    expect(toolDetail.referenced?.output).toMatchObject({ text: expect.stringContaining(tool.name) });
    expect(await status("/monitor/api/spans/nope")).toBe(404);
    expect(await status("/monitor/api/traces/nope")).toBe(404);
  });

  it("models: per role and model, calls and tokens add up to the model-call spans", async () => {
    const m = await get<ModelsResponse>("/monitor/api/models", WEEK);
    const llm = allSpans().filter((s) => s.kind === "llm");
    expect(m.rows.reduce((n, r) => n + r.calls, 0)).toBe(llm.length);
    expect(m.rows.reduce((n, r) => n + r.tokens.cacheRead, 0)).toBe(llm.reduce((n, s) => n + (s.tokens?.cacheRead ?? 0), 0));
    expect(m.rows.find((r) => r.role === "helper")?.model).toBe("claude-haiku-5-5");
    expect(m.inputByTurn[0].turn).toBe(1);
    expect(m.largest).toHaveLength(10);
  });

  it("tools, tools/sites, gate and helpers", async () => {
    const t = await get<ToolsResponse>("/monitor/api/tools", WEEK);
    const toolSpans = allSpans().filter((s) => s.kind === "tool");
    expect(t.tools.reduce((n, x) => n + x.calls, 0)).toBe(toolSpans.length);
    expect(t.gate.reduce((n, g) => n + g.count, 0)).toBe(allSpans().filter((s) => s.kind === "gate").length);
    expect(t.helpers.count).toBe(allSpans().filter((s) => s.kind === "helper").length);
    expect((await get<ToolSitesResponse>("/monitor/api/tools/sites", WEEK)).sites).toEqual(t.sites);
    expect(await get<GateResponse>("/monitor/api/gate", WEEK)).toEqual({ gate: t.gate, approvals: t.approvals });
    expect(await get<HelpersResponse>("/monitor/api/helpers", WEEK)).toEqual({ helpers: t.helpers, seek: t.seek });
  });

  it("scripts and scripts/:id: the code, the request, and each call under the script", async () => {
    const s = await get<ScriptsResponse>("/monitor/api/scripts", { ...WEEK, limit: 500 });
    const scripts = allSpans().filter((x) => x.kind === "script");
    expect(s.items).toHaveLength(scripts.length);
    expect(Object.values(s.outcomes).reduce((a, b) => a + b, 0)).toBe(scripts.length);
    const first = s.items[0];
    expect(first.code).toContain("await parallel(");
    expect(first.request.length).toBeGreaterThan(0);
    const detail = await get<ScriptDetailResponse>(`/monitor/api/scripts/${first.spanId}`);
    expect(detail.calls.length).toBe(first.calls);
    expect(detail.calls.every((c) => c.parentSpanId === first.spanId)).toBe(true);
    expect(detail.limits).toMatchObject({ wallMs: 90_000, maxCalls: 40 });
    const ok = await get<ScriptsResponse>("/monitor/api/scripts", { ...WEEK, outcome: "ok", limit: 500 });
    expect(ok.items.every((x) => x.outcome === "ok")).toBe(true);
  });

  it("channels and channels/paths", async () => {
    const c = await get<ChannelsResponse>("/monitor/api/channels", WEEK);
    const ins = allSpans().filter((s) => s.kind === "channel.in");
    expect(c.channels.reduce((n, x) => n + x.inbound, 0)).toBe(ins.length);
    expect(c.phone.calls).toBe(allSpans().filter((s) => s.kind === "call").length);
    const paths = await get<ChannelPathsResponse>("/monitor/api/channels/paths", WEEK);
    expect(paths.paths).toEqual(c.paths);
    expect(paths.paths.reduce((n, p) => n + p.count, 0)).toBe(new Set(ins.map((s) => s.traceId)).size);
  });

  it("store and system", async () => {
    const s = await get<StoreResponse>("/monitor/api/store", WEEK);
    expect(s.methods.map((m) => m.method)).toEqual(expect.arrayContaining(["tasks.get", "transaction"]));
    expect(s.tables.find((t) => t.table === "trace_spans")?.rows).toBe(store.snapshotState().telemetry.spans.length);
    expect(s.telemetry.spans).toBe(store.snapshotState().telemetry.spans.length);
    const sys = await get<SystemResponse>("/monitor/api/system", WEEK);
    expect(sys).toMatchObject({ codeVersion: "fd994c9", restarts: 1, queues: { tasks: 2, outbox: 0, telemetry: 0 }, monitor: { mode: "on" } });
    expect(sys.roles.map((r) => [r.role, r.model])).toContainEqual(["helper", "claude-haiku-5-5"]);
    expect(sys.memory.floorMb).toBe(400);
    expect(sys.memory.freeMb.length).toBeGreaterThan(0);
  });

  it("refuses bad ranges and parameters", async () => {
    expect(await status("/monitor/api/overview?from=abc")).toBe(400);
    expect(await status(`/monitor/api/overview?from=${NOW}&to=${NOW - 1}`)).toBe(400);
    expect(await status("/monitor/api/traces?groupBy=model")).toBe(400);
    expect(await status("/monitor/api/export?format=xml")).toBe(400);
  });
});

describe("export", () => {
  it("gives one CSV row per trace with a fixed header, and NDJSON with one object per line", async () => {
    const csv = await fetch(`${base}/monitor/api/export?what=traces&format=csv&from=${WEEK.from}&to=${WEEK.to}`);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain("catscan-traces-");
    const lines = (await csv.text()).trim().split("\r\n");
    expect(lines[0].startsWith("traceId,taskId,channel,goal,status,startedAt")).toBe(true);
    expect(lines).toHaveLength(allSummaries().length + 1);

    const nd = await fetch(`${base}/monitor/api/export?what=spans&format=ndjson&from=${WEEK.from}&to=${WEEK.to}`);
    const objects = (await nd.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(objects).toHaveLength(allSpans().length);
    expect(objects[0]).toHaveProperty("spanId");
    expect(objects[0]).toHaveProperty("tokens.input");
  });
});

describe("screenshots", () => {
  it("serves a file from the screenshot folder and refuses anything outside it", async () => {
    const ok = await fetch(`${base}/monitor/api/screenshot?path=t1-look.png`);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).length).toBeGreaterThan(0);
    for (const bad of ["../catscan-outside/secret.png", path.join(outside, "secret.png"), "link.png", "t1-look.txt", "%2e%2e/%2e%2e/etc/passwd.png"]) {
      const res = await fetch(`${base}/monitor/api/screenshot?path=${encodeURIComponent(bad)}`);
      expect([400, 404], bad).toContain(res.status);
    }
  });

  it("serves a screenshot folder that sits under a dot folder, as staging's .staging/screenshots does", async () => {
    const dotted = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "catscan-dot-")), ".staging", "screenshots");
    fs.mkdirSync(dotted, { recursive: true });
    fs.writeFileSync(path.join(dotted, "t2-look.png"), Buffer.from("iVBORw0KGgo=", "base64"));
    const monitor = createMonitor({ env: {}, store: new FakeStore(), codeVersion: "x" });
    const app = express().use("/monitor/api", monitor.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: dotted }));
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    try {
      const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/monitor/api/screenshot?path=`;
      expect((await fetch(`${at}t2-look.png`)).status).toBe(200);
      expect([400, 404]).toContain((await fetch(`${at}${encodeURIComponent("../../.staging/screenshots/../t2-look.png")}`)).status);
    } finally {
      await new Promise((r) => srv.close(r));
      await monitor.stop();
    }
  });
});

describe("the live feed", () => {
  it("sends the backlog, then each new event, as server-sent events", async () => {
    const span: SpanRecord = { ...store.snapshotState().telemetry.spans[0], spanId: "live-1" };
    hub.spanStarted(span);
    const controller = new AbortController();
    const res = await fetch(`${base}/monitor/api/live`, { signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const events: LiveEvent[] = [];
    let buffer = "";
    const readUntil = async (n: number) => {
      while (events.length < n) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const data = part.split("\n").find((l) => l.startsWith("data: "));
          if (data) events.push(JSON.parse(data.slice(6)) as LiveEvent);
        }
      }
    };
    await readUntil(1);
    expect(events[0]).toMatchObject({ type: "span-start", spanId: "live-1" });
    hub.spanEnded(span);
    await readUntil(2);
    expect(events[1]).toMatchObject({ type: "span", span: { spanId: "live-1" } });
    controller.abort();
  });

  it("gives a helper card the URL of the helper's latest screenshot, and none outside the folder", async () => {
    const base0: SpanRecord = { ...store.snapshotState().telemetry.spans[0], kind: "tool", agent: "helper-2", name: "observe", attrs: {} };
    hub.spanEnded({ ...base0, spanId: "h-shot-1", attrs: { screenshot: path.join(shots, "t1-look.png") } });
    hub.spanEnded({ ...base0, spanId: "h-shot-2", attrs: { screenshot: path.join(outside, "secret.png") } });
    const controller = new AbortController();
    const res = await fetch(`${base}/monitor/api/live?since=0`, { signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    const helperEvents = () =>
      text
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)) as LiveEvent)
        .filter((e): e is Extract<LiveEvent, { type: "helper" }> => e.type === "helper");
    while (helperEvents().length < 2) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    const [inside, out] = helperEvents().slice(-2);
    expect(inside).toMatchObject({ agent: "helper-2", step: "observe", status: "running", screenshotUrl: "/monitor/api/screenshot?path=t1-look.png" });
    expect(out.screenshotUrl).toBeNull();
    expect(JSON.stringify(helperEvents())).not.toContain(shots);
  });
});

describe("where the API is mounted", () => {
  it("is on the private panel app only, never the public phone app", () => {
    const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    const mounts = main.split("\n").filter((l) => l.includes("/monitor/api"));
    expect(new Set(mounts.filter((l) => /\.use\(/.test(l)).map((l) => l.trim().split(".use(")[0]))).toEqual(new Set(["panelApp"]));
    expect(main).not.toMatch(/vapiApp\.use\(\s*["'`]\/monitor/);
    expect(main).not.toMatch(/vapiApp\.use\([^)]*monitor\.router/);
  });

  it("serves the console, the old panel and their API on the private panel app only", () => {
    const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    expect(main.match(/mountWebPages\((\w+)/g)).toEqual(["mountWebPages(panelApp"]);
    // One panel router per signed-in user, over that user's harness.
    expect(main.match(/(\w+)\.use\("\/", perUser\(\(h\) => createPanelRouter\(h\.runner\)/g)).toEqual(['panelApp.use("/", perUser((h) => createPanelRouter(h.runner)']);
  });

  it("feeds the live stream from the monitor's own tracer", async () => {
    const monitor = createMonitor({ env: {}, store: new FakeStore(), codeVersion: "x" });
    const app = express();
    app.use("/monitor/api", monitor.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: null }));
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    await monitor.telemetry.trace({ traceId: "task-live", name: "Find seats" }, () => monitor.telemetry.span({ kind: "tool", name: "observe" }, async () => {}));
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/monitor/api/live?since=0`, { signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    while ((text.match(/\n\n/g) ?? []).length < 4) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    const types = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => (JSON.parse(l.slice(6)) as LiveEvent).type);
    expect(types.slice(0, 4)).toEqual(["span-start", "span-start", "span", "span"]);
    await monitor.stop();
    await new Promise((r) => srv.close(r));
  });

  it("answers 503 when monitoring is off", async () => {
    const off = createMonitor({ env: { MONITOR: "off" }, store: new FakeStore(), codeVersion: "x" });
    const app = express();
    app.use("/monitor/api", off.router({ status: async () => ({ activeTaskId: null, queuedCount: 0 }), screenshotDir: null }));
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/monitor/api/overview`);
    expect(res.status).toBe(503);
    await new Promise((r) => srv.close(r));
  });
});

void traceIds;
