import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../src/model/store/migrator";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import { MetricBuffer } from "../src/monitor/metrics";
import { startSampler } from "../src/monitor/sampler";
import { instrumentStore } from "../src/monitor/taps/store";
import { FakeStore } from "./fakes";
import { memoryTracer } from "./monitorHarness";

function checkpoint(goal: string) {
  return { goal, criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 };
}

/** A fake store whose task reads take `ms`, so store time is visible. */
function slowStore(ms: number): FakeStore {
  const store = new FakeStore();
  const get = store.tasks.get;
  store.tasks.get = async (id) => {
    await new Promise((r) => setTimeout(r, ms));
    return get(id);
  };
  return store;
}

function metricNames(m: ReturnType<typeof memoryTracer>): Map<string, { value: number; count: number }> {
  const out = new Map<string, { value: number; count: number }>();
  for (const p of m.metrics.drain()) {
    const prev = out.get(p.name) ?? { value: 0, count: 0 };
    out.set(p.name, { value: prev.value + p.value, count: prev.count + p.count });
  }
  return out;
}

describe("the store tap", () => {
  it("charges store time to the span it ran in and counts it per method", async () => {
    const m = memoryTracer();
    const store = instrumentStore(slowStore(30), m.tracer);
    await m.tracer.span({ kind: "tool", name: "observe" }, async () => {
      await store.tasks.get("missing");
      await store.tasks.get("missing");
    });
    await m.tracer.span({ kind: "tool", name: "reason" }, async () => {});

    const observe = m.spans.find((s) => s.name === "observe")!;
    expect(observe.attrs.storeCalls).toBe(2);
    expect(observe.attrs.storeMs as number).toBeGreaterThanOrEqual(55);
    expect(observe.attrs.storeMs as number).toBeLessThanOrEqual(observe.durationMs + 1);
    expect(m.spans.find((s) => s.name === "reason")!.attrs.storeCalls).toBeUndefined();
    expect(metricNames(m).get("store.tasks.get")?.count).toBe(2);
  });

  it("covers a transaction once on the span, and still counts the calls inside it per method", async () => {
    const m = memoryTracer();
    const store = instrumentStore(slowStore(20), m.tracer);
    await m.tracer.span({ kind: "tool", name: "act" }, async () => {
      await store.transaction(async (tx) => {
        await tx.tasks.get("a");
        await tx.tasks.get("b");
      });
      await store.settings.update({ maxTurns: 50 });
    });

    const act = m.spans.find((s) => s.name === "act")!;
    // The transaction and settings.update: two outermost calls; the reads inside are not added again.
    expect(act.attrs.storeCalls).toBe(2);
    expect(act.attrs.storeMs as number).toBeGreaterThanOrEqual(35);
    expect(act.attrs.storeMs as number).toBeLessThanOrEqual(act.durationMs + 1);
    const metrics = metricNames(m);
    expect(metrics.get("store.transaction")?.count).toBe(1);
    expect(metrics.get("store.tasks.get")?.count).toBe(2);
    expect(metrics.get("store.settings.update")?.count).toBe(1);
  });

  it("does not count telemetry's own reads and writes", async () => {
    const m = memoryTracer();
    const store = instrumentStore(new FakeStore(), m.tracer);
    await m.tracer.span({ kind: "tool", name: "observe" }, async () => {
      await store.telemetry.write({ spans: [], payloads: [], metrics: [] });
      await store.telemetry.listSpans("t");
    });
    expect(m.spans[0].attrs.storeCalls).toBeUndefined();
    expect([...metricNames(m).keys()].some((k) => k.startsWith("store.telemetry"))).toBe(false);
  });

  it("leaves the store working the same", async () => {
    const m = memoryTracer();
    const store: Store = instrumentStore(new FakeStore(), m.tracer);
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({ conversationId: conv.id, channel: "panel", mode: "ai", goal: "g", status: "running", checkpoint: checkpoint("g") });
    await expect(store.transaction(async (tx) => {
      await tx.tasks.updateStatus(task.id, "failed");
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    expect((await store.tasks.get(task.id))?.status).toBe("running");
    expect(instrumentStore(store, m.tracer)).toBe(store);
  });
});

describe("the sampler", () => {
  it("writes each gauge as a per-minute point and skips one that throws", async () => {
    vi.useFakeTimers();
    try {
      const metrics = new MetricBuffer();
      const stop = startSampler(metrics, [
        { name: "memory.free_mb", read: () => 900 },
        { name: "queue.outbox", read: async () => 3 },
        { name: "broken", read: () => { throw new Error("no"); } },
      ], 10_000);
      await vi.advanceTimersByTimeAsync(20_000);
      stop();
      const points = metrics.drain();
      const free = points.filter((p) => p.name === "memory.free_mb");
      expect(free.reduce((n, p) => n + p.count, 0)).toBe(2);
      expect(free.reduce((n, p) => n + p.value, 0)).toBe(1800);
      expect(points.some((p) => p.name === "queue.outbox")).toBe(true);
      expect(points.some((p) => p.name === "broken")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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

describe.skipIf(!pgAvailable)("the store tap on Postgres", () => {
  const schema = `store_tap_test_${randomUUID().replace(/-/g, "")}`;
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

  it("counts the calls inside a Postgres transaction, whose store is a new object", async () => {
    const m = memoryTracer();
    const traced = instrumentStore(store, m.tracer);
    await m.tracer.span({ kind: "tool", name: "act" }, async () => {
      await traced.transaction(async (tx) => {
        const conv = await tx.conversations.getOrCreateActive("panel", 6);
        await tx.tasks.create({ conversationId: conv.id, channel: "panel", mode: "ai", goal: "g", status: "queued", checkpoint: checkpoint("g") });
      });
    });
    const act = m.spans.find((s) => s.name === "act")!;
    expect(act.attrs.storeCalls).toBe(1);
    const metrics = metricNames(m);
    expect(metrics.get("store.transaction")?.count).toBe(1);
    expect(metrics.get("store.tasks.create")?.count).toBe(1);
    expect(metrics.get("store.conversations.getOrCreateActive")?.count).toBe(1);
  });
});
