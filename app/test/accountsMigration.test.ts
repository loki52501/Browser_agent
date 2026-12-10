import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR, listMigrationFiles, runMigrations } from "../src/model/store/migrator";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import { freshSchema, pgAvailable } from "./pgTestDb";

const HARNESS_TABLES = [
  "conversations", "tasks", "messages", "llm_calls", "tool_calls", "approvals", "handoffs", "calls",
  "outbox", "episodes", "knowledge_entries", "knowledge_history", "skills", "persona_facts",
  "persona_preferences", "retrieval_logs", "trace_spans", "trace_summaries",
];

describe.skipIf(!pgAvailable)("migration 009 on a database that already has data", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let before008: string;

  beforeAll(async () => {
    db = await freshSchema("accounts_mig");
    before008 = await fs.mkdtemp(path.join(os.tmpdir(), "mig-008-"));
    for (const file of await listMigrationFiles()) {
      if (file < "009") await fs.copyFile(path.join(DEFAULT_MIGRATIONS_DIR, file), path.join(before008, file));
    }
    await runMigrations(db.pool, before008);

    // The store writes today's schema (user_id on every row), so the pre-009 rows go in as raw SQL.
    const { rows: conv } = await db.pool.query(
      `INSERT INTO conversations (channel, started_at, last_message_at, status) VALUES ('terminal', now(), now(), 'open') RETURNING id`,
    );
    const { rows: task } = await db.pool.query(
      `INSERT INTO tasks (conversation_id, goal, mode, channel, status, checkpoint_json)
       VALUES ($1, 'pre-009 task', 'ai', 'terminal', 'done', '{}'::jsonb) RETURNING id`,
      [conv[0].id],
    );
    await db.pool.query(
      `INSERT INTO llm_calls (task_id, turn, purpose, model, request_json, response_json,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms)
       VALUES ($1, 1, 'loop', 'm', '{}'::jsonb, '{}'::jsonb, 1, 1, 0, 0, 1)`,
      [task[0].id],
    );
    await db.pool.query(`INSERT INTO persona_facts (fact_key, fact_value, source) VALUES ('city', 'Bengaluru', 'owner')`);
    await db.pool.query(
      `INSERT INTO auth_secrets (id, passcode_hash, totp_secret_enc) VALUES (1, 'passcode-hash', 'totp-enc')`,
    );

    await runMigrations(db.pool);
  });

  afterAll(async () => {
    await db?.drop();
    if (before008) await fs.rm(before008, { recursive: true, force: true });
  });

  it("creates one owner that holds the old approval secrets, and drops auth_secrets", async () => {
    const { rows } = await db.pool.query(`SELECT role, status, approval_passcode_hash, totp_secret_enc FROM users`);
    expect(rows).toEqual([
      { role: "owner", status: "invited", approval_passcode_hash: "passcode-hash", totp_secret_enc: "totp-enc" },
    ]);
    const { rows: gone } = await db.pool.query(`SELECT to_regclass('auth_secrets') AS t`);
    expect(gone[0].t).toBeNull();
  });

  it("gives every existing row of every harness table to the owner, NOT NULL except the app's own spans", async () => {
    const { rows: owner } = await db.pool.query(`SELECT id FROM users WHERE role = 'owner'`);
    for (const table of HARNESS_TABLES) {
      const { rows } = await db.pool.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE user_id = $1)::int AS owned FROM ${table}`,
        [owner[0].id],
      );
      expect({ table, owned: rows[0].owned }).toEqual({ table, owned: rows[0].total });
    }
    const { rows: nullable } = await db.pool.query(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = $1 AND column_name = 'user_id' AND is_nullable = 'YES' AND table_name = ANY($2)`,
      [db.schema, HARNESS_TABLES],
    );
    // Migration 010: a span outside any user's work (an outbox poll, a startup check) has no user.
    expect(nullable.map((r) => r.table_name).sort()).toEqual(["trace_spans", "trace_summaries"]);
    const { rows: llm } = await db.pool.query(`SELECT count(*)::int AS n FROM llm_calls`);
    expect(llm[0].n).toBe(1);
  });

  it("keeps the approval flow reading the owner's secrets through the owner's store", async () => {
    const store = new PgStore(db.pool, await ownerUserId(db.pool));
    expect((await store.authSecrets.get())?.passcodeHash).toBe("passcode-hash");
    await store.authSecrets.upsertPasscode("new-hash");
    expect((await store.authSecrets.get())?.passcodeHash).toBe("new-hash");
  });

  it("gives rows the owner's store writes after the migration to the owner", async () => {
    const store = new PgStore(db.pool, await ownerUserId(db.pool));
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const { rows } = await db.pool.query(
      `SELECT c.user_id = u.id AS owned FROM conversations c, users u WHERE c.id = $1 AND u.role = 'owner'`,
      [conv.id],
    );
    expect(rows[0].owned).toBe(true);
  });

  it("shows the owner's pre-009 memory through the owner's store", async () => {
    const store = new PgStore(db.pool, await ownerUserId(db.pool));
    expect((await store.persona.listFacts()).map((f) => [f.key, f.value])).toEqual([["city", "Bengaluru"]]);
  });
});
