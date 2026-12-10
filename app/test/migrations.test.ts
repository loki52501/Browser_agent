import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MIGRATIONS_DIR,
  listMigrationFiles,
  runMigrations,
} from "../src/model/store/migrator";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");

const EXPECTED_TABLES = [
  "conversations",
  "tasks",
  "messages",
  "llm_calls",
  "tool_calls",
  "settings",
  "retrieval_logs",
  "episodes",
  "knowledge_entries",
  "knowledge_history",
  "skills",
  "persona_facts",
  "persona_preferences",
  "approvals",
  "handoffs",
  "calls",
  "outbox",
  "auth_secrets",
  "model_providers",
  "model_settings",
  "users",
  "invites",
  "sessions",
  "phone_checks",
  "audit_log",
  "login_throttle",
  "telegram_link_codes",
  "email_changes",
] as const;

/** CATScan telemetry (006): no foreign keys to the app's tables, deleted on their own schedule. */
const TELEMETRY_TABLES = ["trace_spans", "trace_payloads", "trace_summaries", "monitor_metrics"] as const;

const APPEND_ONLY_TABLES = [
  "llm_calls",
  "tool_calls",
  "retrieval_logs",
  "knowledge_history",
] as const;

const TASK_SCOPED_TABLES = [
  "messages",
  "llm_calls",
  "tool_calls",
  "retrieval_logs",
  "episodes",
  "knowledge_history",
  "approvals",
  "handoffs",
  "calls",
  "outbox",
] as const;

function extractCreateTableBody(sql: string, tableName: string): string {
  const pattern = new RegExp(
    `CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${tableName}\\s*\\(([\\s\\S]*?)\\n\\);`,
    "i",
  );
  const match = sql.match(pattern);
  if (!match) {
    throw new Error(`Could not find CREATE TABLE block for ${tableName}`);
  }
  return match[1];
}

interface QueryRecord {
  sql: string;
  params?: unknown[];
}

function createMockPool(options: {
  alreadyApplied?: string[];
  failOnSqlMatch?: string;
} = {}) {
  const queries: QueryRecord[] = [];
  const applied = new Set(options.alreadyApplied ?? []);
  let released = false;

  const client = {
    async query(sql: string, params?: unknown[]) {
      queries.push({ sql, params });
      if (options.failOnSqlMatch && sql.includes(options.failOnSqlMatch)) {
        throw new Error(`Simulated SQL failure for: ${options.failOnSqlMatch}`);
      }
      if (sql.includes("SELECT filename FROM schema_migrations")) {
        return {
          rows: [...applied].sort().map((filename) => ({ filename })),
        };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        applied.add(String(params?.[0]));
      }
      return { rows: [] };
    },
    release() {
      released = true;
    },
  };

  const pool = {
    async connect() {
      return client;
    },
  } as unknown as Pool;

  return {
    pool,
    queries,
    get released() {
      return released;
    },
  };
}

describe("SQL migrations", () => {
  it("lists migration files in deterministic order", async () => {
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    expect(files).toEqual([
      "001_core.sql",
      "002_memory.sql",
      "003_auth_channels.sql",
      "004_scope_gate_facts.sql",
      "005_tool_call_parent.sql",
      "006_telemetry.sql",
      "007_model_settings.sql",
      "008_owner_time_zone.sql",
      "009_accounts.sql",
      "010_harness_rls.sql",
      "011_channel_links.sql",
      "012_user_email.sql",
      "013_call_usage.sql",
      "014_helper_ceiling.sql",
    ]);
    expect(DEFAULT_MIGRATIONS_DIR).toBe(MIGRATIONS_DIR);
  });

  it("defines the app tables, the model settings tables and the 4 telemetry tables", async () => {
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    const contents = await Promise.all(
      files.map((file) => fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8")),
    );
    const combinedSql = contents.join("\n");

    const foundTables: string[] = [];
    for (const match of combinedSql.matchAll(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_]+)\s*\(/gi,
    )) {
      foundTables.push(match[1].toLowerCase());
    }

    expect(foundTables).toHaveLength(EXPECTED_TABLES.length + TELEMETRY_TABLES.length);
    for (const table of [...EXPECTED_TABLES, ...TELEMETRY_TABLES]) {
      expect(foundTables).toContain(table);
    }
  });

  it("gives telemetry tables no foreign key, so a telemetry write never blocks a task write", async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, "006_telemetry.sql"), "utf8");
    expect(sql).not.toMatch(/\bREFERENCES\b/i);
  });

  it("uses TIMESTAMPTZ for all timestamp columns with no bare TIMESTAMP", async () => {
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    for (const file of files) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const withoutComments = sql.replace(/--.*$/gm, "");
      if (/\bCREATE\s+TABLE\b/i.test(withoutComments)) {
        expect(withoutComments).toMatch(/\bTIMESTAMPTZ\b/);
      }
      expect(withoutComments).not.toMatch(/\bTIMESTAMP\b(?!\s+WITH\s+TIME\s+ZONE)/i);
    }
  });

  it("attaches append-only triggers to all 4 log/history tables", async () => {
    const sql001 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "001_core.sql"),
      "utf8",
    );
    const sql002 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "002_memory.sql"),
      "utf8",
    );
    const combinedSql = `${sql001}\n${sql002}`;

    expect(sql001).toMatch(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+prevent_log_mutation\s*\(/i);

    for (const table of APPEND_ONLY_TABLES) {
      const triggerRegex = new RegExp(
        `CREATE\\s+TRIGGER\\s+\\w+\\s+BEFORE\\s+UPDATE\\s+OR\\s+DELETE\\s+ON\\s+${table}\\s+FOR\\s+EACH\\s+ROW\\s+EXECUTE\\s+FUNCTION\\s+prevent_log_mutation\\s*\\(`,
        "i",
      );
      expect(combinedSql).toMatch(triggerRegex);
    }
  });

  it("includes task_id on every task-scoped table", async () => {
    const files = await listMigrationFiles(MIGRATIONS_DIR);
    const contents = await Promise.all(
      files.map((file) => fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8")),
    );
    const combinedSql = contents.join("\n");

    for (const table of TASK_SCOPED_TABLES) {
      const body = extractCreateTableBody(combinedSql, table);
      expect(body).toMatch(/\btask_id\s+UUID\b/i);
    }
  });

  it("defines required indexes, constraints, and seed data", async () => {
    const sql001 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "001_core.sql"),
      "utf8",
    );
    const sql002 = await fs.readFile(
      path.join(MIGRATIONS_DIR, "002_memory.sql"),
      "utf8",
    );

    expect(sql001).toMatch(
      /CREATE\s+UNIQUE\s+INDEX[\s\S]*?ON\s+messages\s*\(\s*channel\s*,\s*channel_message_id\s*\)\s*WHERE\s+channel_message_id\s+IS\s+NOT\s+NULL/i,
    );
    expect(sql001).toMatch(/INSERT\s+INTO\s+settings[\s\S]*?ON\s+CONFLICT\s*\(\s*id\s*\)\s*DO\s+NOTHING/i);

    for (const tsvTable of [
      "episodes",
      "knowledge_entries",
      "skills",
      "persona_preferences",
    ]) {
      expect(sql002).toMatch(
        new RegExp(`ON\\s+${tsvTable}\\s+USING\\s+GIN\\s*\\(\\s*search_tsv\\s*\\)`, "i"),
      );
    }

    expect(sql002).toMatch(/INSERT\s+INTO\s+knowledge_entries[\s\S]*?ON\s+CONFLICT[\s\S]*?DO\s+NOTHING/i);
  });
});

describe("migrator", () => {
  it("ignores non-sql files when listing migrations", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "migrator-list-"));
    try {
      await fs.writeFile(path.join(tmpDir, "002_b.sql"), "-- b");
      await fs.writeFile(path.join(tmpDir, "README.md"), "# ignore");
      await fs.writeFile(path.join(tmpDir, "001_a.sql"), "-- a");

      const files = await listMigrationFiles(tmpDir);
      expect(files).toEqual(["001_a.sql", "002_b.sql"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("applies unapplied migrations in transactions and skips already applied ones", async () => {
    const mock = createMockPool({
      alreadyApplied: ["001_core.sql"],
    });

    const applied = await runMigrations(mock.pool, MIGRATIONS_DIR);

    expect(applied).toEqual([
      "002_memory.sql",
      "003_auth_channels.sql",
      "004_scope_gate_facts.sql",
      "005_tool_call_parent.sql",
      "006_telemetry.sql",
      "007_model_settings.sql",
      "008_owner_time_zone.sql",
      "009_accounts.sql",
      "010_harness_rls.sql",
      "011_channel_links.sql",
      "012_user_email.sql",
      "013_call_usage.sql",
      "014_helper_ceiling.sql",
    ]);
    expect(mock.released).toBe(true);

    const sqlTexts = mock.queries.map((q) => q.sql);
    expect(sqlTexts[0]).toContain("CREATE TABLE IF NOT EXISTS schema_migrations");
    expect(sqlTexts[1]).toContain("SELECT filename FROM schema_migrations");

    const beginCount = sqlTexts.filter((s) => s === "BEGIN").length;
    const commitCount = sqlTexts.filter((s) => s === "COMMIT").length;
    expect(beginCount).toBe(13);
    expect(commitCount).toBe(13);

    const insertParams = mock.queries
      .filter((q) => q.sql.startsWith("INSERT INTO schema_migrations"))
      .map((q) => q.params?.[0]);
    expect(insertParams).toEqual([
      "002_memory.sql",
      "003_auth_channels.sql",
      "004_scope_gate_facts.sql",
      "005_tool_call_parent.sql",
      "006_telemetry.sql",
      "007_model_settings.sql",
      "008_owner_time_zone.sql",
      "009_accounts.sql",
      "010_harness_rls.sql",
      "011_channel_links.sql",
      "012_user_email.sql",
      "013_call_usage.sql",
      "014_helper_ceiling.sql",
    ]);
  });

  it("rolls back the transaction and releases client when a migration fails", async () => {
    const mock = createMockPool({
      failOnSqlMatch: "CREATE TABLE IF NOT EXISTS retrieval_logs",
    });

    await expect(runMigrations(mock.pool, MIGRATIONS_DIR)).rejects.toThrow(
      /Simulated SQL failure/,
    );
    expect(mock.released).toBe(true);

    const sqlTexts = mock.queries.map((q) => q.sql);
    expect(sqlTexts).toContain("COMMIT"); // 001_core.sql succeeded
    expect(sqlTexts).toContain("ROLLBACK"); // 002_memory.sql rolled back
    const insertParams = mock.queries
      .filter((q) => q.sql.startsWith("INSERT INTO schema_migrations"))
      .map((q) => q.params?.[0]);
    expect(insertParams).toEqual(["001_core.sql"]);
  });
});
