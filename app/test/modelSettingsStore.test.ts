import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderId, ProviderModel, RoleAssignment } from "../src/model/providers";
import { runMigrations } from "../src/model/store/migrator";
import { PgStore } from "../src/model/store/pgStore";
import type { SaveProviderInput, Store } from "../src/model/store/Store";
import { FakeStore } from "./fakes";

const model: ProviderModel = {
  id: "gpt-test",
  label: "GPT test",
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  capabilities: { vision: true, tools: true, jsonSchema: true, effort: false },
  pricing: { inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: null, cacheWritePerMTok: null },
};

const provider: SaveProviderInput = {
  id: "openrouter" as ProviderId,
  name: "OpenRouter",
  kind: "openai_compatible",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKeyEnc: "v1:iv:tag:ciphertext",
  keyHint: "abcd",
  headers: { "HTTP-Referer": "https://example.test" },
  timeoutMs: 60_000,
  maxRetries: 2,
  enabled: true,
  builtin: false,
  models: [model],
};

const role: RoleAssignment = { role: "helper", providerId: "openrouter" as ProviderId, model: "gpt-test", effort: "low", maxTokens: 2048 };

/** The same behaviour from the fake and from Postgres. */
function contract(makeStore: () => Promise<Store>) {
  it("starts with nothing saved", async () => {
    const saved = await (await makeStore()).modelSettings.load();
    expect(saved.providers).toEqual([]);
    expect(saved.roles).toEqual([]);
    expect(saved.limits).toBeNull();
    expect(Date.parse(saved.updatedAt)).not.toBeNaN();
  });

  it("saves, updates and deletes a provider, and moves updatedAt each time", async () => {
    const store = await makeStore();
    const before = (await store.modelSettings.load()).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const created = await store.modelSettings.saveProvider(provider);
    expect(created).toMatchObject(provider);
    const afterCreate = await store.modelSettings.load();
    expect(afterCreate.providers).toEqual([created]);
    expect(Date.parse(afterCreate.updatedAt)).toBeGreaterThan(Date.parse(before));

    await new Promise((r) => setTimeout(r, 5));
    const updated = await store.modelSettings.saveProvider({ ...provider, name: "OpenRouter 2", apiKeyEnc: null, keyHint: null, models: [] });
    expect(updated).toMatchObject({ name: "OpenRouter 2", apiKeyEnc: null, keyHint: null, models: [] });
    expect(updated.createdAt).toBe(created.createdAt);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));

    await new Promise((r) => setTimeout(r, 5));
    expect(await store.modelSettings.deleteProvider(provider.id)).toBe(true);
    expect(await store.modelSettings.deleteProvider(provider.id)).toBe(false);
    const afterDelete = await store.modelSettings.load();
    expect(afterDelete.providers).toEqual([]);
    expect(Date.parse(afterDelete.updatedAt)).toBeGreaterThan(Date.parse(updated.updatedAt));
  });

  it("replaces the role list and the limits", async () => {
    const store = await makeStore();
    await store.modelSettings.saveRoles([role, { ...role, role: "seek", effort: null, maxTokens: null }]);
    await store.modelSettings.saveRoles([role]);
    const limits = { maxHelpers: 2, helperCeilingSeconds: 120, helperMaxTurns: 10, helperMaxRounds: 2, seekMaxMoves: 6 };
    await store.modelSettings.saveLimits(limits);
    const saved = await store.modelSettings.load();
    expect(saved.roles).toEqual([role]);
    expect(saved.limits).toEqual(limits);
  });

  it("saves the time zone and moves updatedAt", async () => {
    const store = await makeStore();
    const before = await store.modelSettings.load();
    expect(before.timeZone).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    await store.modelSettings.saveTimeZone("America/New_York");
    const saved = await store.modelSettings.load();
    expect(saved.timeZone).toBe("America/New_York");
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
  });
}

describe("model settings in the fake store", () => contract(async () => new FakeStore()));

const liveDbUrl = process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
let pgAvailable = false;
if (liveDbUrl) {
  const probe = new Pool({ connectionString: liveDbUrl, connectionTimeoutMillis: 1500 });
  pgAvailable = await probe
    .query("SELECT 1")
    .then(() => true)
    .catch(() => false);
  await probe.end().catch(() => {});
}

describe.skipIf(!pgAvailable)("model settings in Postgres", () => {
  const schemas: string[] = [];
  const pools: Pool[] = [];
  let admin: Pool;

  beforeAll(() => {
    admin = new Pool({ connectionString: liveDbUrl });
  });

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => {});
    for (const s of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`).catch(() => {});
    await admin?.end().catch(() => {});
  });

  /** A fresh schema per case, so each starts with nothing saved. */
  async function freshPool(): Promise<{ pool: Pool; applied: string[] }> {
    const schema = `model_settings_test_${randomUUID().replace(/-/g, "")}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: liveDbUrl, options: `-c search_path=${schema},public` });
    pools.push(pool);
    return { pool, applied: await runMigrations(pool) };
  }

  it("applies 007_model_settings.sql and 008_owner_time_zone.sql", async () => {
    expect((await freshPool()).applied).toEqual(expect.arrayContaining(["007_model_settings.sql", "008_owner_time_zone.sql"]));
  });

  contract(async () => new PgStore((await freshPool()).pool, "all"));

  it("keeps the key column as the encrypted text it was given", async () => {
    const { pool } = await freshPool();
    await new PgStore(pool, "all").modelSettings.saveProvider(provider);
    const { rows } = await pool.query("SELECT api_key_enc, key_hint FROM model_providers");
    expect(rows).toEqual([{ api_key_enc: "v1:iv:tag:ciphertext", key_hint: "abcd" }]);
  });
});
