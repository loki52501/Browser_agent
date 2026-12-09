import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedMonitor } from "../scripts/seed-monitor";
import { ROLE_OF_PURPOSE } from "../src/model/providers";
import { runMigrations } from "../src/model/store/migrator";
import type { UserId } from "../src/model/accounts";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { SpanRecord, TraceSummary } from "../src/model/telemetry";
import type { TracesResponse } from "../src/monitor/api";
import { createMonitorRouter } from "../src/monitor/http/router";
import { LiveHub } from "../src/monitor/liveHub";
import { FAKE_USER_ID, FakeStore } from "./fakes";

const NOW = Date.UTC(2026, 11, 8, 12, 0);
const FROM = NOW - 7 * 86_400_000;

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

interface Harness {
  store: Store;
  /** The store's own user, who owns the seeded traces. */
  userId: UserId;
  close: () => Promise<void>;
}

/** The same assertions against each store: every filter of the Traces screen, sorting and paging. */
function filterSuite(open: () => Promise<Harness>) {
  let harness: Harness;
  let server: ReturnType<express.Express["listen"]>;
  let base = "";
  let all: TraceSummary[] = [];
  const spansOf = new Map<string, SpanRecord[]>();

  beforeAll(async () => {
    harness = await open();
    await seedMonitor(harness.store, { traces: 60, days: 7, seed: 5, now: NOW, userId: harness.userId });
    all = (await harness.store.telemetry.listSummaries({ from: FROM, to: NOW, limit: 10_000 })).items;
    for (const t of all) spansOf.set(t.traceId, await harness.store.telemetry.listSpans(t.traceId));
    const app = express();
    app.use(
      "/monitor/api",
      createMonitorRouter({
        store: harness.store,
        hub: new LiveHub(),
        codeVersion: "fd994c9",
        startedAt: NOW - 3_600_000,
        monitor: { mode: "on", payloads: "full", payloadDays: 14, spanDays: 180 },
        screenshotDir: null,
        status: async () => ({ activeTaskId: null, queuedCount: 0 }),
        roles: () => [],
        recorder: () => ({ queued: 0, dropped: 0 }),
        now: () => NOW,
      }),
    );
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/monitor/api`;
  }, 60_000);

  afterAll(async () => {
    await new Promise((r) => server?.close(r));
    await harness?.close();
  });

  async function traces(params: Record<string, string | number>): Promise<{ status: number; body: TracesResponse & { error?: string } }> {
    const qs = new URLSearchParams({ from: String(FROM), to: String(NOW), ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
    const res = await fetch(`${base}/traces?${qs}`);
    return { status: res.status, body: (await res.json()) as TracesResponse & { error?: string } };
  }

  /** Every page of a query, small pages, following nextCursor to the end. */
  async function everyPage(params: Record<string, string | number>): Promise<TraceSummary[]> {
    const out: TraceSummary[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const { status, body } = await traces({ ...params, limit: 7, ...(cursor ? { cursor } : {}) });
      expect(status, body.error).toBe(200);
      out.push(...body.items);
      cursor = body.nextCursor;
      if (!cursor) return out;
    }
    throw new Error("paging did not end");
  }

  const ids = (ts: TraceSummary[]) => ts.map((t) => t.traceId).sort();
  const has = (pred: (s: SpanRecord) => boolean) => (t: TraceSummary) => (spansOf.get(t.traceId) ?? []).some(pred);
  /** A value of `values` that some traces match and some do not, so a filter on it is a real test. */
  const partial = <T,>(values: T[], matches: (v: T) => (t: TraceSummary) => boolean, what: string): T => {
    for (const v of new Set(values)) {
      if (v === null || v === undefined || v === "") continue;
      const n = all.filter(matches(v)).length;
      if (n > 0 && n < all.length) return v;
    }
    throw new Error(`the seed has no ${what} that only some traces have`);
  };
  const spans = () => [...spansOf.values()].flat();

  async function expectFilter(params: Record<string, string>, expected: (t: TraceSummary) => boolean) {
    const want = all.filter(expected);
    expect(want.length, `the seed should have traces for ${JSON.stringify(params)}`).toBeGreaterThan(0);
    expect(want.length, `the seed should also have traces without ${JSON.stringify(params)}`).toBeLessThan(all.length);
    const got = await everyPage(params);
    expect(ids(got)).toEqual(ids(want));
  }

  it("filters by settingsHash", async () => {
    const byHash = (hash: string) => (t: TraceSummary) => t.settingsHash === hash;
    const hash = partial(all.map((t) => t.settingsHash), byHash, "settings hash");
    await expectFilter({ settingsHash: hash }, byHash(hash));
  });

  it("filters by tool, and run_script by its script spans", async () => {
    await expectFilter({ tool: "observe" }, has((s) => s.kind === "tool" && s.name === "observe"));
    await expectFilter({ tool: "run_script" }, has((s) => s.kind === "script" || (s.kind === "tool" && s.name === "run_script")));
  });

  it("filters by site", async () => {
    const bySite = (site: string | null) => has((s) => s.site === site);
    const site = partial(spans().map((s) => s.site), bySite, "site");
    await expectFilter({ site: site! }, bySite(site));
  });

  it("filters by model and role, both on the same model call", async () => {
    const llm = spans().filter((s) => s.kind === "llm" && s.model);
    const byModel = (m: string | null) => has((s) => s.kind === "llm" && s.model === m);
    const model = partial(llm.map((s) => s.model), byModel, "model");
    await expectFilter({ model: model! }, byModel(model));
    await expectFilter({ role: "helper" }, has((s) => s.kind === "llm" && ROLE_OF_PURPOSE[s.name] === "helper"));
    const pair = llm.find((s) => ROLE_OF_PURPOSE[s.name] === "orchestrator")?.model;
    const got = await everyPage({ role: "orchestrator", model: pair! });
    expect(ids(got)).toEqual(ids(all.filter(has((s) => s.kind === "llm" && s.model === pair && ROLE_OF_PURPOSE[s.name] === "orchestrator"))));
  });

  it("filters by gate decision", async () => {
    const decisionOf = (s: SpanRecord) => (s.attrs.decision === "refused" ? "refused" : s.attrs.decision === "approval" ? "approval" : "allowed");
    const byDecision = (d: string) => has((s) => s.kind === "gate" && decisionOf(s) === d);
    const decision = partial(spans().filter((s) => s.kind === "gate").map(decisionOf), byDecision, "gate decision");
    await expectFilter({ gate: decision }, byDecision(decision));
  });

  it("filters by scripts with and without", async () => {
    await expectFilter({ scripts: "with" }, (t) => t.scripts > 0);
    await expectFilter({ scripts: "without" }, (t) => t.scripts === 0);
  });

  it("filters by the layer a span failed in", async () => {
    const failedIn = (layer: string) => has((s) => s.layer === layer && s.status === "error");
    const layer = partial(spans().filter((s) => s.status === "error").map((s) => s.layer), failedIn, "failed layer");
    await expectFilter({ errorsIn: layer }, failedIn(layer));
  });

  it("combines span filters with summary filters", async () => {
    const withScriptOn = (c: string | null) => (t: TraceSummary) => t.scripts > 0 && t.channel === c;
    const channel = partial(all.map((t) => t.channel), withScriptOn, "channel");
    await expectFilter({ scripts: "with", channel: channel! }, withScriptOn(channel));
  });

  it("sorts by every key both ways and pages without gaps or repeats", async () => {
    const keys = ["startedAt", "wallMs", "answerMs", "costUsd", "turns", "llmCalls", "toolCalls", "ownerWaitMs"] as const;
    for (const sort of keys) {
      for (const order of ["asc", "desc"] as const) {
        const got = await everyPage({ sort, order });
        expect(ids(got), `${sort} ${order}`).toEqual(ids(all));
        const values = got.map((t) => t[sort] ?? -1);
        const sorted = [...values].sort((a, b) => (order === "asc" ? a - b : b - a));
        expect(values, `${sort} ${order}`).toEqual(sorted);
      }
    }
  });

  it("pages a sorted, filtered list in the same order as one large page", async () => {
    const one = await traces({ sort: "costUsd", order: "desc", scripts: "without", limit: 500 });
    expect(one.body.nextCursor).toBeNull();
    const paged = await everyPage({ sort: "costUsd", order: "desc", scripts: "without" });
    expect(paged.map((t) => t.traceId)).toEqual(one.body.items.map((t) => t.traceId));
  });

  it("groups only the traces that match", async () => {
    const { body } = await traces({ scripts: "with", groupBy: "settingsHash", limit: 500 });
    const groups = body.groups ?? [];
    expect(groups.reduce((n, g) => n + g.requests, 0)).toBe(all.filter((t) => t.scripts > 0).length);
  });

  it("refuses unknown values with 400", async () => {
    for (const [k, v] of [
      ["role", "pilot"],
      ["gate", "maybe"],
      ["scripts", "sometimes"],
      ["errorsIn", "disk"],
      ["sort", "goal"],
      ["order", "sideways"],
      ["groupBy", "channel"],
    ]) {
      const { status, body } = await traces({ [k]: v });
      expect(status, `${k}=${v}`).toBe(400);
      expect(body.error).toContain(k);
    }
  });

  it("refuses a cursor it cannot read on a sorted list", async () => {
    const { status } = await traces({ sort: "costUsd", cursor: "not-a-cursor" });
    expect(status).toBe(400);
  });
}

describe("trace filters on the fake store", () => {
  filterSuite(async () => ({ store: new FakeStore(), userId: FAKE_USER_ID, close: async () => {} }));
});

describe.skipIf(!pgAvailable)("trace filters on Postgres", () => {
  filterSuite(async () => {
    const schema = `catscan_filters_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const admin = new Pool({ connectionString: liveDbUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: liveDbUrl, options: `-c search_path=${schema}` });
    await runMigrations(pool);
    const userId = await ownerUserId(pool);
    const store = new PgStore(pool, userId);
    return {
      store,
      userId,
      close: async () => {
        await store.close().catch(() => {});
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        await admin.end().catch(() => {});
      },
    };
  });
});
