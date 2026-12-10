import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildReport } from "../scripts/monitor-report";
import { seedMonitor } from "../scripts/seed-monitor";
import { runMigrations } from "../src/model/store/migrator";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type { OverviewResponse, ScriptsResponse, TracesResponse } from "../src/monitor/api";
import { createMonitorRouter } from "../src/monitor/http/router";
import { LiveHub } from "../src/monitor/liveHub";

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

const NOW = Date.UTC(2026, 11, 8, 12, 0);
const WEEK = `from=${NOW - 7 * 86_400_000}&to=${NOW}`;

describe.skipIf(!pgAvailable)("a seeded Postgres schema answers every CATScan endpoint", () => {
  const schema = `catscan_seed_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  let admin: Pool;
  let pool: Pool;
  let store: PgStore;
  let server: ReturnType<express.Express["listen"]>;
  let base = "";
  let traceIds: string[] = [];

  beforeAll(async () => {
    admin = new Pool({ connectionString: liveDbUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: liveDbUrl, options: `-c search_path=${schema}` });
    await runMigrations(pool);
    const owner = await ownerUserId(pool);
    store = new PgStore(pool, owner);
    traceIds = (await seedMonitor(store, { traces: 60, days: 7, seed: 11, now: NOW, userId: owner })).traceIds;
    const app = express();
    app.use(
      "/monitor/api",
      createMonitorRouter({
        store,
        hub: new LiveHub(),
        codeVersion: "fd994c9",
        startedAt: NOW - 3_600_000,
        monitor: { mode: "on", payloads: "full", payloadDays: 14, spanDays: 180 },
        screenshotDir: null,
        status: async () => ({ activeTaskId: null, queuedCount: 0 }),
        roles: () => [],
        recorder: () => ({ queued: 0, dropped: 0 }),
        now: () => NOW,
      })
    );
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/monitor/api`;
  }, 60_000);

  afterAll(async () => {
    await new Promise((r) => server?.close(r));
    await store?.close().catch(() => {});
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin?.end().catch(() => {});
  });

  it("answers every endpoint with 200", async () => {
    const one = traceIds[0];
    const spans = await store.telemetry.listSpans(one);
    const script = (await fetch(`${base}/scripts?${WEEK}&limit=1`).then((r) => r.json())) as ScriptsResponse;
    const routes = [
      `overview?${WEEK}`,
      `traces?${WEEK}`,
      `traces?${WEEK}&groupBy=settingsHash`,
      `traces/${one}`,
      `spans/${spans[0].spanId}`,
      `models?${WEEK}`,
      `tools?${WEEK}`,
      `tools/sites?${WEEK}`,
      `gate?${WEEK}`,
      `helpers?${WEEK}`,
      `scripts?${WEEK}`,
      `scripts/${script.items[0].spanId}`,
      `channels?${WEEK}`,
      `channels/paths?${WEEK}`,
      `store?${WEEK}`,
      `system?${WEEK}`,
      `export?what=traces&format=csv&${WEEK}`,
      `export?what=spans&format=ndjson&${WEEK}`,
    ];
    for (const route of routes) {
      const res = await fetch(`${base}/${route}`);
      expect(res.status, `${route}: ${res.status === 200 ? "" : await res.text()}`).toBe(200);
    }
  });

  it("counts what the tables hold", async () => {
    const overview = (await fetch(`${base}/overview?${WEEK}`).then((r) => r.json())) as OverviewResponse;
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM trace_summaries WHERE started_at >= $1 AND started_at < $2`, [new Date(NOW - 7 * 86_400_000), new Date(NOW)]);
    expect(overview.requests).toBe(Number(rows[0].n));
    const traces = (await fetch(`${base}/traces?${WEEK}&limit=500`).then((r) => r.json())) as TracesResponse;
    expect(traces.items).toHaveLength(Number(rows[0].n));
  });

  it("monitor:report agrees with the seeded llm_calls and tool_calls rows", async () => {
    const report = await buildReport(store, traceIds[1], NOW);
    expect(report).toMatch(/tool calls in tool_calls: (\d+) rows, \1 spans pointing at them: match/);
    expect(report).toMatch(/model calls in llm_calls .*: (\d+) rows, \1 spans: match/);
  });
});
