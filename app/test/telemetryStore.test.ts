import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/model/store/migrator";
import type { UserId } from "../src/model/accounts";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { Checkpoint } from "../src/model/types";
import type { SpanRecord, TraceSummary } from "../src/model/telemetry";
import { FAKE_USER_ID, FakeStore } from "./fakes";

const DAY = 24 * 3600 * 1000;

function span(over: Partial<SpanRecord> = {}): SpanRecord {
  return {
    spanId: randomUUID(),
    traceId: "trace-1",
    userId: null,
    parentSpanId: null,
    kind: "llm",
    layer: "ai",
    name: "loop",
    agent: "lead",
    phase: "answer",
    status: "ok",
    error: null,
    startedAt: Date.UTC(2026, 11, 8, 10, 0, 0, 250),
    durationMs: 1200,
    selfMs: 1200,
    model: "claude-opus-5-5",
    providerId: null,
    tokens: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 300 },
    costUsd: 0.0123,
    site: null,
    ref: { table: "llm_calls", id: randomUUID() },
    attrs: { stopReason: "tool_use", effort: "low" },
    hasPayload: true,
    ...over,
  };
}

function summary(over: Partial<TraceSummary> = {}): TraceSummary {
  return {
    traceId: "trace-1",
    userId: null,
    taskId: "trace-1",
    channel: "telegram",
    goal: "Which theater has seats",
    status: "done",
    startedAt: Date.UTC(2026, 11, 8, 10, 0, 0),
    endedAt: Date.UTC(2026, 11, 8, 10, 2, 0),
    wallMs: 120_000,
    workMs: 150_000,
    queueMs: 0,
    firstUpdateMs: 8_000,
    answerMs: 118_000,
    ownerWaitMs: 0,
    layerMs: { channel: 1_000, ai: 90_000, tools: 50_000, store: 2_000, owner: 0, runner: 7_000 },
    llmCalls: 14,
    toolCalls: 31,
    toolErrors: 2,
    tokens: { input: 10_000, output: 2_000, cacheRead: 50_000, cacheWrite: 3_000 },
    costUsd: 0.19,
    afterAnswerCostUsd: 0.02,
    turns: 4,
    helpers: 2,
    scripts: 1,
    gateBlocks: 1,
    approvals: 0,
    handoffs: 0,
    codeVersion: "72afffc",
    settingsHash: "abc",
    settings: { plannerModel: "claude-opus-5-5" },
    ...over,
  };
}

function checkpoint(goal: string): Checkpoint {
  return { goal, criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 };
}

/** The behaviour every Store must show for telemetry: run against the fake and, when reachable, Postgres. */
function telemetryContract(name: string, getStore: () => Store, getUser: () => UserId) {
  describe(`${name}: store.telemetry`, () => {
    // The store's own user writes every span and summary here, so its reads see them.
    const ownSpan = (over: Partial<SpanRecord> = {}) => span({ userId: getUser(), ...over });
    const ownSummary = (over: Partial<TraceSummary> = {}) => summary({ userId: getUser(), ...over });
    it("round-trips spans, sorted by start, and leaves a span written twice as one row", async () => {
      const store = getStore();
      const traceId = randomUUID();
      const later = ownSpan({ traceId, startedAt: Date.UTC(2026, 11, 8, 10, 0, 5), kind: "tool", layer: "tools", name: "act", model: null, tokens: null, costUsd: null, site: "fandango.com", ref: { table: "tool_calls", id: randomUUID() }, hasPayload: false, status: "blocked", error: "refused" });
      const first = ownSpan({ traceId });
      const child = ownSpan({ traceId, parentSpanId: first.spanId, kind: "engine", layer: "tools", name: "snapshot", startedAt: first.startedAt + 10, durationMs: 40, selfMs: 40, model: null, tokens: null, costUsd: null, ref: null, attrs: {}, hasPayload: false });
      await store.telemetry.write({ spans: [later, first, child], payloads: [], metrics: [] });
      await store.telemetry.write({ spans: [first], payloads: [], metrics: [] });

      expect(await store.telemetry.listSpans(traceId)).toEqual([first, child, later]);
      expect(await store.telemetry.getSpan(later.spanId)).toEqual(later);
      expect(await store.telemetry.getSpan("missing")).toBeNull();
      expect(await store.telemetry.listSpans("other-trace")).toEqual([]);
    });

    it("round-trips payloads, including a shared blob refreshed by a later write", async () => {
      const store = getStore();
      const s = ownSpan({ traceId: randomUUID() });
      const payload = {
        spanId: s.spanId,
        traceId: s.traceId,
        input: { system: { blob: "sha256:aa" }, messages: [{ role: "user", content: [{ type: "image", bytes: 2048, mediaType: "image/png" }] }] },
        output: [{ type: "text", text: "Opening the page" }],
        inputBytes: 3000,
        outputBytes: 40,
      };
      const blob = { spanId: "sha256:aa", traceId: "", input: [{ text: "You are the lead" }], output: null, inputBytes: 20, outputBytes: 0 };
      await store.telemetry.write({ spans: [s], payloads: [payload, { ...blob, createdAt: Date.now() - 20 * DAY }], metrics: [] });

      expect(await store.telemetry.getPayload(s.spanId)).toEqual(payload);
      expect(await store.telemetry.getPayload("sha256:aa")).toEqual(blob);
      expect(await store.telemetry.getPayload("missing")).toBeNull();

      // Used again today: the blob outlives a 14-day cut although it was first written 20 days ago.
      await store.telemetry.write({ spans: [], payloads: [blob], metrics: [] });
      await store.telemetry.deleteBefore({ spans: new Date(0), payloads: new Date(Date.now() - 14 * DAY), metrics: new Date(0) });
      expect(await store.telemetry.getPayload("sha256:aa")).toEqual(blob);
    });

    it("adds metric points of the same name and minute together", async () => {
      const store = getStore();
      const minute = Date.UTC(2031, 0, 1, 12, 0);
      const name = `store.tasks.get.${randomUUID()}`;
      await store.telemetry.write({ spans: [], payloads: [], metrics: [{ name, minute, value: 12, count: 3 }] });
      await store.telemetry.write({ spans: [], payloads: [], metrics: [{ name, minute, value: 8, count: 1 }, { name, minute: minute + 60_000, value: 1, count: 1 }] });

      const points = (await store.telemetry.listMetrics({ from: minute, to: minute + 120_000 })).filter((p) => p.name === name);
      expect(points).toEqual([
        { name, minute, value: 20, count: 4 },
        { name, minute: minute + 60_000, value: 1, count: 1 },
      ]);
      expect((await store.telemetry.listMetrics({ from: minute, to: minute + 60_000 })).filter((p) => p.name === name)).toHaveLength(1);
    });

    it("upserts summaries: a later write for the same trace replaces the first", async () => {
      const store = getStore();
      const traceId = randomUUID();
      await store.telemetry.upsertSummary(ownSummary({ traceId, taskId: traceId, status: "running" }));
      const final = ownSummary({ traceId, taskId: traceId, status: "done", costUsd: 0.25 });
      await store.telemetry.upsertSummary(final);
      expect(await store.telemetry.getSummary(traceId)).toEqual(final);
      expect(await store.telemetry.getSummary("missing")).toBeNull();
    });

    it("lists summaries newest first, filtered, a page at a time", async () => {
      const store = getStore();
      const base = Date.UTC(2032, 5, 1, 9, 0);
      const tag = randomUUID().slice(0, 8);
      const rows = [0, 1, 2, 3, 4].map((i) =>
        ownSummary({
          traceId: `${tag}-${i}`,
          taskId: null,
          startedAt: base + i * 60_000,
          status: i === 2 ? "failed" : "done",
          channel: i % 2 === 0 ? "telegram" : "phone",
          codeVersion: i < 3 ? "v1" : "v2",
          goal: i === 4 ? `Book a ${tag} court` : "Find seats",
        })
      );
      for (const r of rows) await store.telemetry.upsertSummary(r);
      const range = { from: base, to: base + 5 * 60_000 };

      const first = await store.telemetry.listSummaries({ ...range, limit: 2 });
      expect(first.items.map((s) => s.traceId)).toEqual([`${tag}-4`, `${tag}-3`]);
      const second = await store.telemetry.listSummaries({ ...range, limit: 2, cursor: first.nextCursor });
      expect(second.items.map((s) => s.traceId)).toEqual([`${tag}-2`, `${tag}-1`]);
      const third = await store.telemetry.listSummaries({ ...range, limit: 2, cursor: second.nextCursor });
      expect(third.items.map((s) => s.traceId)).toEqual([`${tag}-0`]);
      expect(third.nextCursor).toBeNull();

      expect((await store.telemetry.listSummaries({ ...range, limit: 10, status: "failed" })).items.map((s) => s.traceId)).toEqual([`${tag}-2`]);
      expect((await store.telemetry.listSummaries({ ...range, limit: 10, channel: "phone" })).items).toHaveLength(2);
      expect((await store.telemetry.listSummaries({ ...range, limit: 10, codeVersion: "v2" })).items).toHaveLength(2);
      expect((await store.telemetry.listSummaries({ ...range, limit: 10, q: tag.toUpperCase() })).items.map((s) => s.traceId)).toEqual([`${tag}-4`]);
      expect((await store.telemetry.listSummaries({ from: base + 60_000, to: base + 120_000, limit: 10 })).items.map((s) => s.traceId)).toEqual([`${tag}-1`]);
    });

    it("retention deletes spans, payloads and metrics by age and keeps summaries", async () => {
      const store = getStore();
      const traceId = randomUUID();
      const now = Date.now();
      const old = ownSpan({ traceId, startedAt: now - 200 * DAY });
      const recent = ownSpan({ traceId, startedAt: now - DAY });
      const name = `gauge.${randomUUID()}`;
      const oldMinute = Math.floor((now - 40 * DAY) / 60_000) * 60_000;
      const newMinute = Math.floor((now - DAY) / 60_000) * 60_000;
      await store.telemetry.write({
        spans: [old, recent],
        payloads: [
          { spanId: old.spanId, traceId, input: "old prompt", output: null, inputBytes: 10, outputBytes: 0, createdAt: now - 20 * DAY },
          { spanId: recent.spanId, traceId, input: "new prompt", output: null, inputBytes: 10, outputBytes: 0, createdAt: now - DAY },
        ],
        metrics: [
          { name, minute: oldMinute, value: 1, count: 1 },
          { name, minute: newMinute, value: 2, count: 1 },
        ],
      });
      await store.telemetry.upsertSummary(ownSummary({ traceId, taskId: traceId, startedAt: now - 200 * DAY }));

      const deleted = await store.telemetry.deleteBefore({
        spans: new Date(now - 180 * DAY),
        payloads: new Date(now - 14 * DAY),
        metrics: new Date(now - 30 * DAY),
      });

      expect(deleted.spans).toBeGreaterThanOrEqual(1);
      expect(deleted.payloads).toBeGreaterThanOrEqual(1);
      expect(deleted.metrics).toBeGreaterThanOrEqual(1);
      expect((await store.telemetry.listSpans(traceId)).map((s) => s.spanId)).toEqual([recent.spanId]);
      expect(await store.telemetry.getPayload(old.spanId)).toBeNull();
      expect((await store.telemetry.getPayload(recent.spanId))?.input).toBe("new prompt");
      const points = (await store.telemetry.listMetrics({ from: oldMinute, to: now })).filter((p) => p.name === name);
      expect(points.map((p) => p.value)).toEqual([2]);
      expect(await store.telemetry.getSummary(traceId)).not.toBeNull();
    });

    it("queries spans by time range and kind, oldest first, up to a limit", async () => {
      const store = getStore();
      const base = Date.UTC(2033, 0, 1, 8, 0);
      const traceId = randomUUID();
      const spans = [0, 1, 2, 3].map((i) => ownSpan({ traceId, startedAt: base + i * 1000, kind: i % 2 === 0 ? "llm" : "tool", layer: i % 2 === 0 ? "ai" : "tools", name: `s${i}` }));
      await store.telemetry.write({ spans: [...spans].reverse(), payloads: [], metrics: [] });
      const range = { from: base, to: base + 4000 };
      expect((await store.telemetry.querySpans({ ...range, limit: 10 })).map((s) => s.name)).toEqual(["s0", "s1", "s2", "s3"]);
      expect((await store.telemetry.querySpans({ ...range, kinds: ["tool"], limit: 10 })).map((s) => s.name)).toEqual(["s1", "s3"]);
      expect((await store.telemetry.querySpans({ ...range, limit: 2 })).map((s) => s.name)).toEqual(["s0", "s1"]);
      expect((await store.telemetry.querySpans({ from: base + 1000, to: base + 2000, limit: 10 })).map((s) => s.name)).toEqual(["s1"]);
    });

    it("reports table sizes, pending deliveries and memory look-ups", async () => {
      const store = getStore();
      const conv = await store.conversations.getOrCreateActive("telegram", 6);
      const task = await store.tasks.create({ conversationId: conv.id, channel: "telegram", mode: "ai", goal: "g", status: "running", checkpoint: checkpoint("g") });
      await store.outbox.enqueue({ taskId: task.id, channel: "telegram", kind: "text", payload: { text: "hi" } });
      await store.retrievalLogs.append({ taskId: task.id, turn: 1, mode: "turn", signature: { site: "a.example", url: "https://a.example", pageType: "other", phase: "find", tags: [], goalWords: [], signatureHash: "h" }, topCandidates: [], packedItemIds: ["k1", "k2"], totalTokens: 240 });
      await store.telemetry.write({ spans: [ownSpan({ traceId: task.id })], payloads: [], metrics: [] });

      const stats = await store.telemetry.stats({ from: Date.now() - 60_000, to: Date.now() + 60_000 });
      const rows = (table: string) => stats.tables.find((t) => t.table === table)?.rows ?? -1;
      expect(rows("tasks")).toBeGreaterThanOrEqual(1);
      expect(rows("trace_spans")).toBeGreaterThanOrEqual(1);
      expect(stats.outboxPending).toBeGreaterThanOrEqual(1);
      expect(stats.retrievals).toContainEqual({ totalTokens: 240, packed: 2 });
      expect(stats.telemetry.spans).toBe(rows("trace_spans"));
      expect(stats.telemetry.oldestSpan).not.toBeNull();
    });

    it("lists a task's approvals and hand-offs for owner-wait time", async () => {
      const store = getStore();
      const conv = await store.conversations.getOrCreateActive("telegram", 6);
      const task = await store.tasks.create({ conversationId: conv.id, channel: "telegram", mode: "ai", goal: "Book", status: "running", checkpoint: checkpoint("Book") });
      const other = await store.tasks.create({ conversationId: conv.id, channel: "telegram", mode: "ai", goal: "Other", status: "queued", checkpoint: checkpoint("Other") });
      const approval = await store.approvals.create({
        taskId: task.id,
        level: "one_tap",
        step: { action: "click", role: "button", name: "Pay" },
        site: "shop.example",
        summary: "Pay $5",
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await store.approvals.approve(approval.id);
      const handoff = await store.handoffs.create({ taskId: task.id, reason: "Bot check", url: "https://shop.example", tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) });
      await store.handoffs.create({ taskId: other.id, reason: "Other", url: "https://x.example", tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) });

      const waits = await store.telemetry.taskWaits(task.id);
      expect(waits.approvals.map((a) => [a.id, a.status])).toEqual([[approval.id, "approved"]]);
      expect(waits.approvals[0].resolvedAt).not.toBeNull();
      expect(waits.handoffs.map((h) => h.id)).toEqual([handoff.id]);
    });
  });
}

telemetryContract("FakeStore", () => new FakeStore(), () => FAKE_USER_ID);

describe("FakeStore telemetry and transactions", () => {
  it("keeps telemetry written during a transaction that rolls back", async () => {
    const store = new FakeStore();
    const s = span({ traceId: "t-rollback" });
    await expect(
      store.transaction(async () => {
        await store.telemetry.write({ spans: [s], payloads: [], metrics: [] });
        throw new Error("task write failed");
      })
    ).rejects.toThrow("task write failed");
    expect(await store.telemetry.listSpans("t-rollback")).toHaveLength(1);
  });
});

const liveDbUrl = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
let pgAvailable = false;
if (liveDbUrl) {
  const probe = new Pool({ connectionString: liveDbUrl, connectionTimeoutMillis: 1500 });
  try {
    await probe.query("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  } finally {
    await probe.end().catch(() => {});
  }
}

describe.skipIf(!pgAvailable)("PgStore telemetry (live Postgres)", () => {
  const schema = `telemetry_test_${randomUUID().replace(/-/g, "")}`;
  let admin: Pool;
  let pool: Pool;
  let store: PgStore;

  beforeAll(async () => {
    admin = new Pool({ connectionString: liveDbUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: liveDbUrl, options: `-c search_path=${schema},public` });
    await runMigrations(pool);
    store = new PgStore(pool, await ownerUserId(pool));
  });

  afterAll(async () => {
    await store?.close().catch(() => {});
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin?.end().catch(() => {});
  });

  telemetryContract("PgStore", () => store, () => store.scope as UserId);
});
