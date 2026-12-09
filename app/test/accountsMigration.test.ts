import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR, listMigrationFiles, runMigrations } from "../src/model/store/migrator";
import { PgStore } from "../src/model/store/pgStore";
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

    const store = new PgStore(db.pool);
    const conv = await store.conversations.getOrCreateActive("terminal", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "terminal",
      mode: "ai",
      goal: "pre-009 task",
      status: "done",
      checkpoint: { goal: "pre-009 task", criteria: [], checked: [], next: "", inflightStep: null, finishRejections: 0 },
    });
    await store.llmCalls.append({
      taskId: task.id, turn: 1, purpose: "loop", model: "m", inputTokens: 1, outputTokens: 1,
      cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 1, stopReason: "end_turn", responseText: "ok",
    });
    await store.persona.upsertFact("city", "Bengaluru", "owner");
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

  it("gives every existing row of every harness table to the owner, NOT NULL", async () => {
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
    expect(nullable).toEqual([]);
    const { rows: llm } = await db.pool.query(`SELECT count(*)::int AS n FROM llm_calls`);
    expect(llm[0].n).toBe(1);
  });

  it("keeps the approval flow reading the owner's secrets through the store", async () => {
    const store = new PgStore(db.pool);
    expect((await store.authSecrets.get())?.passcodeHash).toBe("passcode-hash");
    await store.authSecrets.upsertPasscode("new-hash");
    expect((await store.authSecrets.get())?.passcodeHash).toBe("new-hash");
  });

  it("gives rows written after the migration to the owner too", async () => {
    const store = new PgStore(db.pool);
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const { rows } = await db.pool.query(
      `SELECT c.user_id = u.id AS owned FROM conversations c, users u WHERE c.id = $1 AND u.role = 'owner'`,
      [conv.id],
    );
    expect(rows[0].owned).toBe(true);
  });
});
