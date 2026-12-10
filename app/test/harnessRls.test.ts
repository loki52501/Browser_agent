import { randomUUID } from "node:crypto";
import type { QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UserId } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { createPgStores, ownerUserId, scopeSql, type PgStore, type PgStores } from "../src/model/store/pgStore";
import type { SpanRecord } from "../src/model/telemetry";
import type { Checkpoint, TaskRecord } from "../src/model/types";
import { freshSchema, pgAvailable, pgTestUrl } from "./pgTestDb";

const A = "0a0a0a0a-0000-4000-8000-00000000000a" as UserId;

describe("scopeSql", () => {
  it("makes a user's filter and a user's insert the same appended parameter, leaving the others in place", () => {
    const out = scopeSql("UPDATE tasks SET goal = $2 WHERE id = $1 AND user_id = :user", ["t1", "g"], A);
    expect(out).toEqual({ text: "UPDATE tasks SET goal = $2 WHERE id = $1 AND user_id = $3::uuid", values: ["t1", "g", A] });
    const insert = scopeSql("INSERT INTO skills (user_id, name) VALUES (:user, $1)", ["s"], A);
    expect(insert).toEqual({ text: "INSERT INTO skills (user_id, name) VALUES ($2::uuid, $1)", values: ["s", A] });
  });

  it("drops the filter for all users, aliased or not, and writes no user", () => {
    const filtered = scopeSql(
      "SELECT c.* FROM conversations c WHERE c.user_id = :user AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.user_id = :user)",
      ["x"],
      "all",
    );
    expect(filtered).toEqual({
      text: "SELECT c.* FROM conversations c WHERE TRUE AND NOT EXISTS (SELECT 1 FROM episodes e WHERE TRUE)",
      values: ["x"],
    });
    expect(scopeSql("INSERT INTO skills (user_id, name) VALUES (:user, $1)", ["s"], "all").text).toBe(
      "INSERT INTO skills (user_id, name) VALUES (NULL, $1)",
    );
  });

  it("leaves SQL without the marker as it is", () => {
    expect(scopeSql("SELECT * FROM settings WHERE id = 1", undefined, A)).toEqual({ text: "SELECT * FROM settings WHERE id = 1", values: undefined });
  });
});

function checkpoint(goal: string): Checkpoint {
  return { goal, criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 };
}

/** SQL on a store's own connection with no user filter: what a store method that forgot one would run. */
function unfiltered(store: PgStore, text: string, values?: unknown[]): Promise<QueryResult> {
  return (store as unknown as { query(text: string, values?: unknown[]): Promise<QueryResult> }).query(text, values);
}

/**
 * The same isolation through the Store API on both connections: as the app's RLS role, and as the
 * superuser the admin scripts keep, where RLS is bypassed and the store's own filters are all there is.
 */
describe.skipIf(!pgAvailable).each([
  { connection: "the app's RLS role", appRole: true },
  { connection: "the superuser (store filters alone)", appRole: false },
])("each user's harness on Postgres, as $connection", ({ appRole }) => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let stores: PgStores;
  let ownerId: UserId;
  let bobId: UserId;
  let a: PgStore;
  let b: PgStore;

  async function startTask(store: PgStore, goal: string): Promise<TaskRecord> {
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    return store.tasks.create({ conversationId: conv.id, channel: "panel", mode: "ai", goal, status: "running", checkpoint: checkpoint(goal) });
  }

  beforeAll(async () => {
    db = await freshSchema("harness_rls");
    await runMigrations(db.pool);
    ownerId = await ownerUserId(db.pool);
    const { rows } = await db.pool.query(`INSERT INTO users (username, role, status) VALUES ('bob', 'member', 'invited') RETURNING id`);
    bobId = rows[0].id as UserId;
    stores = createPgStores({ connectionString: pgTestUrl, options: `-c search_path=${db.schema},public`, appRole });
    a = stores.forUser(ownerId);
    b = stores.forUser(bobId);
  });

  afterAll(async () => {
    await stores?.close().catch(() => {});
    await db?.drop();
  });

  it("keeps the owner's task, approval and hand-off out of another user's reach, by id, token or list", async () => {
    const task = await startTask(a, "Buy tea");
    const approval = await a.approvals.create({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Pay" },
      site: "shop.example",
      summary: "Pay $5",
      tokenHash: `tok-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const handoff = await a.handoffs.create({ taskId: task.id, reason: "captcha", url: "https://shop.example", tokenHash: `tok-${randomUUID()}`, expiresAt: new Date(Date.now() + 60_000) });

    expect(task.userId).toBe(ownerId);
    expect(await b.tasks.get(task.id)).toBeNull();
    expect(await b.tasks.listByConversation(task.conversationId)).toEqual([]);
    expect((await b.tasks.listRecoverable()).map((t) => t.id)).not.toContain(task.id);
    expect(await b.tasks.getActive()).toBeNull();
    expect(await b.tasks.finish(task.id, "failed", "not yours")).toBeNull();

    expect(await b.approvals.get(approval.id)).toBeNull();
    expect(await b.approvals.getByTokenHash(approval.tokenHash)).toBeNull();
    expect(await b.approvals.listPending()).toEqual([]);
    expect(await b.approvals.approve(approval.id)).toBeNull();
    expect(await b.telemetry.taskWaits(task.id)).toEqual({ approvals: [], handoffs: [] });

    expect(await b.handoffs.get(handoff.id)).toBeNull();
    expect(await b.handoffs.getByTokenHash(handoff.tokenHash)).toBeNull();
    expect(await b.handoffs.listPending()).toEqual([]);
    expect(await b.handoffs.resolve(handoff.id, "resumed")).toBeNull();

    // The owner's rows are untouched by those attempts.
    expect((await a.tasks.get(task.id))?.status).toBe("running");
    expect((await a.approvals.get(approval.id))?.status).toBe("pending");
    expect((await a.handoffs.get(handoff.id))?.status).toBe("pending");
  });

  it("keeps the owner's memory (episode, knowledge, skill, persona fact) out of another user's reach", async () => {
    const conv = await a.conversations.getOrCreateActive("terminal", 6);
    const episode = await a.episodes.create({ kind: "task", conversationId: conv.id, channel: "terminal", goal: "Order headphones", summary: "Ordered quiet headphones" });
    const entry = await a.knowledge.create({ type: "pitfall", site: "shop.example", text: "Voucher box needs Enter before Apply." });
    const skill = await a.skills.create({ name: "Buy espresso beans", goalPattern: "Buy espresso beans", site: "shop.example", parameters: [], steps: [] });
    await a.persona.upsertFact("shoe_size", "44", "owner");

    expect(await b.episodes.get(episode.id)).toBeNull();
    expect(await b.episodes.search("headphones")).toEqual([]);
    expect(await b.episodes.listRecent(50)).toEqual([]);
    expect(await b.conversations.get(conv.id)).toBeNull();

    expect(await b.knowledge.get(entry.id)).toBeNull();
    expect(await b.knowledge.getHistory(entry.id)).toEqual([]);
    // The seeded knowledge of migration 002 is the owner's too.
    expect(await b.knowledge.listActive()).toEqual([]);
    expect(await b.knowledge.update(entry.id, { text: "rewritten" }, "test", "owner")).toBeNull();

    expect(await b.skills.get(skill.id)).toBeNull();
    expect(await b.skills.search("espresso")).toEqual([]);
    expect(await b.skills.listActive()).toEqual([]);

    expect((await b.persona.listFacts()).map((f) => f.key)).not.toContain("shoe_size");
    expect(await b.persona.deleteFact("shoe_size")).toBe(false);

    expect((await a.episodes.get(episode.id))?.summary).toBe("Ordered quiet headphones");
    expect((await a.knowledge.get(entry.id))?.text).toBe("Voucher box needs Enter before Apply.");
    expect((await a.skills.search("espresso")).map((s) => s.id)).toEqual([skill.id]);
    expect((await a.persona.listFacts()).find((f) => f.key === "shoe_size")?.value).toBe("44");
  });

  it("keeps two values when both users save the same persona fact key", async () => {
    await a.persona.upsertFact("city", "Bengaluru", "owner");
    await b.persona.upsertFact("city", "Lisbon", "owner");
    await b.persona.upsertFact("city", "Porto", "owner");

    expect((await a.persona.listFacts()).find((f) => f.key === "city")?.value).toBe("Bengaluru");
    expect((await b.persona.listFacts()).filter((f) => f.key === "city").map((f) => f.value)).toEqual(["Porto"]);
  });

  it("keeps approval secrets per user", async () => {
    await a.authSecrets.upsertPasscode("owner-hash");
    expect((await a.authSecrets.get())?.passcodeHash).toBe("owner-hash");
    expect((await b.authSecrets.get())?.passcodeHash).toBeNull();
    await b.authSecrets.upsertPasscode("bob-hash");
    expect((await a.authSecrets.get())?.passcodeHash).toBe("owner-hash");
    expect(await stores.all.authSecrets.get()).toBeNull();
    await expect(stores.all.authSecrets.upsertPasscode("nobody")).rejects.toThrow();
  });

  it("shows a user only their own traces, and a span's payload only to the user whose trace it is", async () => {
    const span = (userId: UserId | null, traceId: string): SpanRecord => ({
      spanId: randomUUID(), traceId, userId, parentSpanId: null, kind: "llm", layer: "ai", name: "loop", agent: "lead",
      phase: "answer", status: "ok", error: null, startedAt: Date.now(), durationMs: 10, selfMs: 10, model: null, providerId: null,
      tokens: null, costUsd: null, site: null, ref: null, attrs: {}, hasPayload: true,
    });
    const mine = span(ownerId, randomUUID());
    const appOwn = span(null, randomUUID());
    const blob = { spanId: `sha256:${randomUUID()}`, traceId: "", input: "shared prompt", output: null, inputBytes: 13, outputBytes: 0 };
    // The recorder writes every user's spans through the all-users store.
    await stores.all.telemetry.write({
      spans: [mine, appOwn],
      payloads: [{ spanId: mine.spanId, traceId: mine.traceId, input: "owner prompt", output: null, inputBytes: 12, outputBytes: 0 }, blob],
      metrics: [],
    });

    expect(await a.telemetry.listSpans(mine.traceId)).toEqual([mine]);
    expect(await b.telemetry.listSpans(mine.traceId)).toEqual([]);
    expect(await b.telemetry.getSpan(mine.spanId)).toBeNull();
    expect(await a.telemetry.getSpan(appOwn.spanId)).toBeNull();
    expect((await stores.all.telemetry.getSpan(appOwn.spanId))?.userId).toBeNull();

    expect((await a.telemetry.getPayload(mine.spanId))?.input).toBe("owner prompt");
    expect(await b.telemetry.getPayload(mine.spanId)).toBeNull();
    expect((await b.telemetry.getPayload(blob.spanId))?.input).toBe("shared prompt");
  });

  it("lets the all-users store read every user's tasks but write none", async () => {
    const owners = await startTask(a, "Owner errand");
    const bobs = await startTask(b, "Bob errand");

    expect((await stores.all.tasks.get(owners.id))?.userId).toBe(ownerId);
    expect((await stores.all.tasks.get(bobs.id))?.userId).toBe(bobId);
    expect((await stores.all.tasks.listRecoverable()).map((t) => t.id)).toEqual(expect.arrayContaining([owners.id, bobs.id]));

    await expect(
      stores.all.tasks.create({ conversationId: owners.conversationId, channel: "panel", mode: "ai", goal: "nobody's", status: "queued", checkpoint: checkpoint("nobody's") }),
    ).rejects.toMatchObject({ code: "23502" });
    await expect(stores.all.persona.upsertFact("city", "Nowhere", "owner")).rejects.toMatchObject({ code: "23502" });
  });

  it.skipIf(!appRole)("backs every filter with RLS: a query that forgets its filter sees only its own user's rows", async () => {
    const task = await startTask(a, "Owner secret errand");
    await a.persona.upsertFact("rls_probe", "owner value", "owner");
    await b.persona.upsertFact("rls_probe", "bob value", "owner");

    const facts = await unfiltered(b, "SELECT user_id, fact_key, fact_value FROM persona_facts");
    expect(facts.rows.length).toBeGreaterThan(0);
    expect(facts.rows.every((r) => r.user_id === bobId)).toBe(true);
    expect(facts.rows.find((r) => r.fact_key === "rls_probe")?.fact_value).toBe("bob value");

    expect((await unfiltered(b, "SELECT * FROM tasks WHERE id = $1", [task.id])).rows).toEqual([]);
    expect((await unfiltered(b, "UPDATE tasks SET goal = 'stolen' WHERE id = $1", [task.id])).rowCount).toBe(0);
    expect((await unfiltered(b, "DELETE FROM persona_facts WHERE fact_key = 'rls_probe' AND user_id = $1", [ownerId])).rowCount).toBe(0);
    await expect(
      unfiltered(b, "INSERT INTO persona_facts (user_id, fact_key, fact_value, source) VALUES ($1, 'planted', 'x', 'bob')", [ownerId]),
    ).rejects.toMatchObject({ code: "42501" });

    expect((await a.tasks.get(task.id))?.goal).toBe("Owner secret errand");
    expect((await a.persona.listFacts()).find((f) => f.key === "rls_probe")?.value).toBe("owner value");
    expect((await a.persona.listFacts()).map((f) => f.key)).not.toContain("planted");
  });
});
