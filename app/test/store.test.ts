import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/model/store/migrator";
import type { UserId } from "../src/model/accounts";
import { ownerUserId, PgStore } from "../src/model/store/pgStore";
import type {
  Checkpoint,
  GateDecisionRecord,
  PageSignature,
} from "../src/model/types";

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

type MockResponder = (
  sql: string,
  params?: unknown[],
) => { rows: Record<string, unknown>[]; rowCount?: number };

function createMockPool(responder: MockResponder) {
  const queries: RecordedQuery[] = [];
  let releaseCount = 0;
  let endCount = 0;

  const client = {
    async query(sql: string, params?: unknown[]): Promise<QueryResult> {
      queries.push({ sql, params });
      const res = responder(sql, params);
      return {
        command: "",
        rowCount: res.rowCount ?? res.rows.length,
        oid: 0,
        fields: [],
        rows: res.rows,
      };
    },
    release() {
      releaseCount += 1;
    },
  } as unknown as PoolClient;

  const pool = {
    async connect() {
      return client;
    },
    async query(sql: string, params?: unknown[]) {
      return client.query(sql, params);
    },
    async end() {
      endCount += 1;
    },
  } as unknown as Pool;

  return {
    pool,
    queries,
    get releaseCount() {
      return releaseCount;
    },
    get endCount() {
      return endCount;
    },
  };
}

function makeCheckpoint(goal = "Test goal"): Checkpoint {
  return {
    goal,
    criteria: ["verify price"],
    checked: [],
    next: "look",
    inflightStep: null,
    finishRejections: 0,
  };
}

function makeSignature(site = "demo.shop"): PageSignature {
  return {
    site,
    url: `https://${site}/item`,
    pageType: "item_page",
    phase: "find",
    tags: ["price_visible"],
    goalWords: ["buy", "headphones"],
    signatureHash: "sig-123",
  };
}

const MOCK_USER = "00000000-0000-4000-8000-000000000001" as UserId;

describe("PgStore unit tests (mocked pg Pool)", () => {
  it("manages top-level BEGIN/COMMIT/ROLLBACK and nested SAVEPOINTs", async () => {
    const mock = createMockPool((sql) => {
      if (sql.includes("FROM conversations WHERE id =")) {
        return {
          rows: [
            {
              id: "conv-1",
              channel: "terminal",
              started_at: new Date("2026-01-01T00:00:00Z"),
              last_message_at: new Date("2026-01-01T00:00:00Z"),
              ended_at: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);

    const conv = await store.transaction(async (tx) => {
      await expect(
        tx.transaction(async () => {
          throw new Error("inner boom");
        }),
      ).rejects.toThrow("inner boom");
      return tx.conversations.get("conv-1");
    });

    expect(conv?.id).toBe("conv-1");
    expect(mock.releaseCount).toBe(1);

    const sqls = mock.queries.map((q) => q.sql);
    expect(sqls).toEqual([
      "BEGIN",
      "SAVEPOINT sp_1",
      "ROLLBACK TO SAVEPOINT sp_1",
      expect.stringContaining("FROM conversations WHERE id ="),
      "COMMIT",
    ]);

    await expect(
      store.transaction(async () => {
        throw new Error("outer boom");
      }),
    ).rejects.toThrow("outer boom");

    expect(mock.releaseCount).toBe(2);
    expect(mock.queries.slice(-2).map((q) => q.sql)).toEqual([
      "BEGIN",
      "ROLLBACK",
    ]);

    await store.close();
    expect(mock.endCount).toBe(1);
  });

  it("handles conversations.getOrCreateActive idle check and rollover", async () => {
    const now = new Date("2026-01-02T12:00:00.000Z");
    const staleDate = new Date("2026-01-02T00:00:00.000Z"); // 12h ago (> 6h)

    const mock = createMockPool((sql) => {
      if (sql.includes("FROM conversations") && sql.includes("ended_at IS NULL")) {
        return {
          rows: [
            {
              id: "conv-old",
              channel: "telegram",
              started_at: staleDate,
              last_message_at: staleDate,
              ended_at: null,
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO conversations")) {
        return {
          rows: [
            {
              id: "conv-new",
              channel: "telegram",
              started_at: now,
              last_message_at: now,
              ended_at: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);
    const created = await store.conversations.getOrCreateActive(
      "telegram",
      6,
      now,
    );

    expect(created.id).toBe("conv-new");
    expect(created.startedAt).toBe(now.toISOString());
    expect(
      mock.queries.some((q) => q.sql.startsWith("UPDATE conversations")),
    ).toBe(true);
  });

  it("handles messages.insertIdempotent insert and duplicate conflict fetch", async () => {
    let seen = false;
    const msgRow = {
      id: "msg-1",
      conversation_id: "conv-1",
      task_id: null,
      channel: "telegram",
      channel_message_id: "tg-42",
      direction: "in",
      content: "hello",
      created_at: new Date("2026-01-01T00:00:00Z"),
    };

    const mock = createMockPool((sql) => {
      if (sql.startsWith("INSERT INTO messages")) {
        if (!seen) {
          seen = true;
          return { rows: [msgRow] };
        }
        return { rows: [] };
      }
      if (sql.startsWith("SELECT * FROM messages")) {
        return { rows: [msgRow] };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);
    const first = await store.messages.insertIdempotent({
      conversationId: "conv-1",
      channel: "telegram",
      externalId: "tg-42",
      role: "owner",
      content: "hello",
    });
    const second = await store.messages.insertIdempotent({
      conversationId: "conv-1",
      channel: "telegram",
      externalId: "tg-42",
      role: "owner",
      content: "hello",
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.message.id).toBe("msg-1");
    expect(second.message.role).toBe("owner");
    expect(mock.queries[0].sql).toContain(
      "ON CONFLICT (user_id, channel, channel_message_id) WHERE channel_message_id IS NOT NULL",
    );
  });

  it("maps tasks metadata, approvals atomic consume/lock, and outbox SKIP LOCKED", async () => {
    const mock = createMockPool((sql, params) => {
      if (sql.startsWith("INSERT INTO tasks")) {
        return {
          rows: [
            {
              id: "task-1",
              conversation_id: "conv-1",
              goal: "Buy tea",
              mode: "ai",
              channel: "panel",
              status: "running",
              turn_count: 0,
              consecutive_failed_turns: 0,
              checkpoint_json: JSON.parse(String(params?.[6])),
              pending_question: null,
              summary: null,
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
              finished_at: null,
            },
          ],
        };
      }
      if (sql.includes("WHERE id = $1 AND status = 'approved' AND expires_at > now()")) {
        return { rows: [] };
      }
      if (sql.includes("failed_attempts = failed_attempts + 1")) {
        return {
          rows: [
            {
              id: "app-1",
              task_id: "task-1",
              level: "full",
              status: "locked",
              site: "demo.shop",
              action_label: "click",
              summary: "Pay",
              step_json: { action: "click", role: "button", name: "Pay" },
              token_hash: "hash-1",
              failed_attempts: 5,
              expires_at: "2026-01-01T01:00:00.000Z",
              resolved_at: "2026-01-01T00:05:00.000Z",
              used_at: null,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.includes("FOR UPDATE SKIP LOCKED")) {
        return {
          rows: [
            {
              id: "out-1",
              task_id: "task-1",
              conversation_id: "conv-1",
              channel: "telegram",
              kind: "message",
              payload_json: { text: "Done" },
              status: "pending",
              attempts: 0,
              max_attempts: 3,
              next_attempt_at: "2026-01-01T00:00:00.000Z",
              last_error: null,
              sent_at: null,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);

    const task = await store.tasks.create({
      conversationId: "conv-1",
      channel: "panel",
      mode: "ai",
      goal: "Buy tea",
      status: "running",
      checkpoint: makeCheckpoint("Buy tea"),
      skillId: "skill-7",
    });
    expect(task.skillId).toBe("skill-7");
    expect(task.startedAt).not.toBeNull();
    expect(
      (task.checkpoint as unknown as Record<string, unknown>).__taskMeta,
    ).toBeUndefined();

    const consumed = await store.approvals.consumeApproved("app-1");
    expect(consumed).toBeNull();
    expect(
      mock.queries.some((q) =>
        q.sql.includes(
          "UPDATE approvals\n         SET status = 'used', used_at = now()\n         WHERE id = $1 AND status = 'approved' AND expires_at > now()",
        ),
      ),
    ).toBe(true);

    const locked = await store.approvals.incrementFailedAttempts("app-1", 5);
    expect(locked?.status).toBe("locked");
    expect(locked?.failedAttempts).toBe(5);

    const claimed = await store.outbox.claimPending(10);
    expect(claimed).toHaveLength(1);
    expect(claimed[0].payload).toEqual({ text: "Done" });
    expect(mock.queries.at(-1)?.sql).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("maps settings ms/seconds and throws clearly when settings row is missing", async () => {
    const emptyMock = createMockPool(() => ({ rows: [] }));
    const emptyStore = new PgStore(emptyMock.pool, MOCK_USER);
    await expect(emptyStore.settings.get()).rejects.toThrow(
      /Settings row \(id=1\) not found/,
    );

    const mock = createMockPool(() => ({
      rows: [
        {
          id: 1,
          full_turns_in_context: 4,
          max_prompt_tokens: 24000,
          retrieval_token_budget: 800,
          max_turns: 120,
          max_consecutive_failed_turns: 4,
          conversation_idle_hours: 6,
          phone_callback_threshold_sec: 45,
          approval_timeout_ms: 300000,
          handoff_timeout_ms: 180000,
          approval_max_attempts: 5,
          retrieval_weights_json: {
            tagMatch: 2,
            goalMatch: 3,
            confidence: 1,
            recency: 0.5,
            novelty: 0.25,
            priorityRule: 5,
            priorityPitfall: 4,
            prioritySkill: 3.5,
            prioritySiteFact: 3,
            priorityPreference: 2.5,
            priorityEpisode: 1.5,
            __memoryEnabled: false,
          },
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    }));
    const store = new PgStore(mock.pool, MOCK_USER);
    const settings = await store.settings.get();
    expect(settings.approvalTimeoutSeconds).toBe(300);
    expect(settings.handoffTimeoutSeconds).toBe(180);
    expect(settings.memoryEnabled).toBe(false);
    expect(
      (settings.retrievalWeights as unknown as Record<string, unknown>)
        .__memoryEnabled,
    ).toBeUndefined();
  });

  it("builds FTS queries for episodes and skills and maps tool/llm/retrieval records", async () => {
    const mock = createMockPool((sql) => {
      if (sql.includes("FROM episodes") && sql.includes("plainto_tsquery")) {
        return {
          rows: [
            {
              id: "ep-1",
              kind: "task",
              conversation_id: "conv-1",
              task_id: "task-1",
              channel: "terminal",
              goal: "Find wireless headphones",
              sites_json: ["demo.shop"],
              status: "done",
              turns: 3,
              duration_ms: 1200,
              what_worked: JSON.stringify(["Sorted by rating"]),
              what_failed: null,
              summary: "Bought Sony headphones",
              message_ids_json: ["m-1"],
              owner_grade: null,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.includes("FROM skills") && sql.includes("plainto_tsquery")) {
        return { rows: [] };
      }
      if (sql.startsWith("INSERT INTO retrieval_logs")) {
        return {
          rows: [
            {
              id: "ret-1",
              task_id: "task-1",
              turn: 2,
              query_text: "checkout",
              signature_json: { ...makeSignature(), __mode: "recall" },
              top_candidates_json: [],
              packed_ids: ["k-1"],
              tokens_used: 42,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);
    const episodes = await store.episodes.search("headphones", "task", 5);
    expect(episodes).toHaveLength(1);
    expect(episodes[0].whatWorked).toEqual(["Sorted by rating"]);
    expect(mock.queries[0].sql).toContain("plainto_tsquery('english', $1)");

    await store.skills.search("checkout", "demo.shop");
    expect(mock.queries[1].sql).toContain("plainto_tsquery('english', $1)");

    const ret = await store.retrievalLogs.append({
      taskId: "task-1",
      turn: 2,
      mode: "recall",
      query: "checkout",
      signature: makeSignature(),
      topCandidates: [],
      packedItemIds: ["k-1"],
      totalTokens: 42,
    });
    expect(ret.mode).toBe("recall");
    expect(
      (ret.signature as unknown as Record<string, unknown>).__mode,
    ).toBeUndefined();
  });

  it("maps handoffs, calls, persona, authSecrets, knowledge history/rollback, and tool/llm calls", async () => {
    const kEntryRow = {
      id: "k-1",
      entry_type: "rule",
      site: "demo.shop",
      page_types_json: ["checkout"],
      phases_json: ["pay"],
      required_tags_json: [],
      boost_tags_json: [],
      text: "Check shipping before paying",
      times_retrieved: 0,
      times_used: 0,
      times_helped: 0,
      times_failed: 0,
      confidence: 0.7,
      last_used_at: null,
      active: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };

    const mock = createMockPool((sql, params) => {
      if (sql.startsWith("INSERT INTO handoffs")) {
        return {
          rows: [
            {
              id: "hoff-1",
              task_id: "task-1",
              reason: "captcha",
              url: "https://demo.shop/login",
              token_hash: "tok-h",
              status: "pending",
              expires_at: "2026-01-01T01:00:00.000Z",
              resolved_at: null,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO calls")) {
        return {
          rows: [
            {
              id: "call-1",
              vapi_call_id: "vapi-1",
              conversation_id: "conv-1",
              task_id: "task-1",
              direction: "outbound",
              control_url: "https://vapi.ai/ctrl",
              started_at: "2026-01-01T00:00:00.000Z",
              ended_at: null,
              ended_reason: null,
              transcript: null,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO persona_facts")) {
        return {
          rows: [
            {
              id: "pf-1",
              fact_key: "city",
              fact_value: "Bengaluru",
              source: "owner",
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO persona_preferences")) {
        return {
          rows: [
            {
              id: "pp-1",
              key: "shipping:pp-1",
              description: "Prefer express delivery",
              site: "demo.shop",
              evidence_task_ids_json: ["task-1"],
              confirmations: 2,
              confidence: 0.8,
              contradiction_history_json: { category: "shipping" },
              active: true,
              last_seen_at: "2026-01-01T00:00:00.000Z",
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.startsWith("UPDATE users SET approval_passcode_hash")) {
        return {
          rows: [
            {
              approval_passcode_hash: "argon2-hash",
              totp_secret_enc: null,
              email_fallback_hash: null,
              email_fallback_expires_at: null,
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO knowledge_entries")) {
        return { rows: [kEntryRow] };
      }
      if (sql.includes("FROM knowledge_history WHERE id = $1")) {
        return {
          rows: [
            {
              id: "kh-1",
              entry_id: "k-1",
              task_id: null,
              action: "update",
              previous_text: JSON.stringify({ text: "Old rule", confidence: 0.4, active: true }),
              new_text: JSON.stringify({ text: "New rule", confidence: 0.7, active: true }),
              previous_confidence: 0.4,
              new_confidence: 0.7,
              reason: "refine",
              proposed_by: "learner",
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.includes("FROM knowledge_entries WHERE id = $1") && sql.includes("FOR UPDATE")) {
        return { rows: [kEntryRow] };
      }
      if (sql.startsWith("UPDATE knowledge_entries")) {
        return {
          rows: [
            {
              ...kEntryRow,
              text: String(params?.[2] ?? "Old rule"),
              confidence: Number(params?.[8] ?? 0.4),
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO llm_calls")) {
        return {
          rows: [
            {
              id: "llm-1",
              task_id: "task-1",
              turn: 1,
              purpose: "loop",
              model: "claude-opus-5-5",
              response_json: { stopReason: "end_turn", responseText: "Done" },
              input_tokens: 10,
              output_tokens: 5,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              duration_ms: 100,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.startsWith("INSERT INTO tool_calls")) {
        return {
          rows: [
            {
              id: "tc-1",
              task_id: "task-1",
              turn: 1,
              tool_name: "act",
              args_json: { step: { action: "click" } },
              result_json: {
                resultText: "Clicked",
                resultJson: { ok: true },
                llmCallId: "llm-1",
              },
              status: "ok",
              screenshot_path: "/tmp/s.png",
              duration_ms: 45,
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const store = new PgStore(mock.pool, MOCK_USER);

    const hoff = await store.handoffs.create({
      taskId: "task-1",
      reason: "captcha",
      url: "https://demo.shop/login",
      tokenHash: "tok-h",
      expiresAt: new Date("2026-01-01T01:00:00Z"),
    });
    expect(hoff.status).toBe("pending");

    const call = await store.calls.upsertCall({
      vapiCallId: "vapi-1",
      conversationId: "conv-1",
      taskId: "task-1",
      direction: "outbound",
      controlUrl: "https://vapi.ai/ctrl",
      status: "ringing",
    });
    expect(call.status).toBe("ringing");

    const fact = await store.persona.upsertFact("city", "Bengaluru", "owner");
    expect(fact.key).toBe("city");

    const pref = await store.persona.createPreference({
      category: "shipping",
      preference: "Prefer express delivery",
      site: "demo.shop",
      evidenceTaskIds: ["task-1"],
      observationCount: 2,
      confidence: 0.8,
    });
    expect(pref.category).toBe("shipping");

    const auth = await store.authSecrets.upsertPasscode("argon2-hash");
    expect(auth.passcodeHash).toBe("argon2-hash");

    const createdK = await store.knowledge.create({
      type: "rule",
      site: "demo.shop",
      text: "Check shipping before paying",
      confidence: 0.7,
    });
    expect(createdK.id).toBe("k-1");

    const rolledBack = await store.knowledge.rollback("kh-1", "revert");
    expect(rolledBack?.text).toBe("Old rule");
    expect(rolledBack?.confidence).toBe(0.4);

    const llm = await store.llmCalls.append({
      taskId: "task-1",
      turn: 1,
      purpose: "loop",
      model: "claude-opus-5-5",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      durationMs: 100,
      stopReason: "end_turn",
      responseText: "Done",
    });
    expect(llm.stopReason).toBe("end_turn");

    const tc = await store.toolCalls.append({
      taskId: "task-1",
      llmCallId: llm.id,
      turn: 1,
      toolName: "act",
      args: { step: { action: "click" } },
      resultText: "Clicked",
      resultJson: { ok: true },
      isError: false,
      screenshotPath: "/tmp/s.png",
      durationMs: 45,
    });
    expect(tc.llmCallId).toBe("llm-1");
    expect(tc.resultJson).toEqual({ ok: true });
    expect(tc.isError).toBe(false);
  });
});

// Probe live Postgres once with a short connect timeout so CI/offline environments skip cleanly.
const liveDbUrl =
  process.env.TEST_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
let pgAvailable = false;

if (liveDbUrl) {
  const probePool = new Pool({
    connectionString: liveDbUrl,
    connectionTimeoutMillis: 1500,
  });
  try {
    await probePool.query("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  } finally {
    await probePool.end().catch(() => {});
  }
}

describe.skipIf(!pgAvailable)("PgStore live Postgres integration", () => {
  const testSchema = `pgstore_test_${randomUUID().replace(/-/g, "")}`;
  let adminPool: Pool;
  let pool: Pool;
  let store: PgStore;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: liveDbUrl });
    await adminPool.query(`CREATE SCHEMA ${testSchema}`);
    pool = new Pool({
      connectionString: liveDbUrl,
      options: `-c search_path=${testSchema},public`,
    });
  });

  afterAll(async () => {
    await store?.close().catch(() => {});
    if (adminPool) {
      await adminPool
        .query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`)
        .catch(() => {});
      await adminPool.end().catch(() => {});
    }
  });

  it("runs migrations idempotently and creates all 18 tables", async () => {
    const first = await runMigrations(pool);
    expect(first).toEqual([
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

    const second = await runMigrations(pool);
    expect(second).toEqual([]);
    store = new PgStore(pool, await ownerUserId(pool));

    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name`,
      [testSchema],
    );
    const tables = rows.map((r) => r.table_name);
    expect(tables).toEqual(
      expect.arrayContaining([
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
        "users",
        "sessions",
        "audit_log",
        "schema_migrations",
      ]),
    );

    const settings = await store.settings.get();
    expect(settings.maxTurns).toBe(120);
    const seededKnowledge = await store.knowledge.listActive();
    expect(seededKnowledge.length).toBeGreaterThanOrEqual(3);
  });

  it("enforces append-only triggers on llm_calls, tool_calls, retrieval_logs, and knowledge_history", async () => {
    const conv = await store.conversations.getOrCreateActive("terminal", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "terminal",
      mode: "ai",
      goal: "Test append-only triggers",
      status: "running",
      checkpoint: makeCheckpoint("Test append-only triggers"),
    });

    const llm = await store.llmCalls.append({
      taskId: task.id,
      turn: 1,
      purpose: "loop",
      model: "claude-opus-5-5",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      durationMs: 250,
      stopReason: "tool_use",
      responseText: "Checking page",
    });

    const tool = await store.toolCalls.append({
      taskId: task.id,
      llmCallId: llm.id,
      turn: 1,
      toolName: "look",
      args: {},
      resultText: "Page loaded",
      isError: false,
      durationMs: 50,
    });

    const child = await store.toolCalls.append({
      taskId: task.id,
      llmCallId: llm.id,
      turn: 1,
      toolName: "observe",
      args: {},
      resultText: "Weather 61F",
      isError: false,
      durationMs: 10,
      parentToolCallId: tool.id,
    });
    expect(child.parentToolCallId).toBe(tool.id);
    expect((await store.toolCalls.get(child.id))?.parentToolCallId).toBe(tool.id);
    expect((await store.toolCalls.get(tool.id))?.parentToolCallId ?? null).toBeNull();

    const ret = await store.retrievalLogs.append({
      taskId: task.id,
      turn: 1,
      mode: "turn",
      signature: makeSignature(),
      topCandidates: [],
      packedItemIds: [],
      totalTokens: 10,
    });

    const knowledge = await store.knowledge.create({
      type: "rule",
      text: "Always verify total before paying.",
      proposedBy: "owner",
    });
    const history = await store.knowledge.getHistory(knowledge.id);
    expect(history).toHaveLength(1);

    await expect(
      pool.query(`UPDATE llm_calls SET model = 'x' WHERE id = $1`, [llm.id]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM llm_calls WHERE id = $1`, [llm.id]),
    ).rejects.toThrow(/append-only/);

    await expect(
      pool.query(`UPDATE tool_calls SET tool_name = 'x' WHERE id = $1`, [
        tool.id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM tool_calls WHERE id = $1`, [tool.id]),
    ).rejects.toThrow(/append-only/);

    await expect(
      pool.query(`UPDATE retrieval_logs SET tokens_used = 0 WHERE id = $1`, [
        ret.id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM retrieval_logs WHERE id = $1`, [ret.id]),
    ).rejects.toThrow(/append-only/);

    await expect(
      pool.query(`UPDATE knowledge_history SET reason = 'x' WHERE id = $1`, [
        history[0].id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM knowledge_history WHERE id = $1`, [
        history[0].id,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it("rolls back transactions on error and supports idempotent message inserts", async () => {
    const conv = await store.conversations.getOrCreateActive("telegram", 6);

    await expect(
      store.transaction(async (tx) => {
        await tx.messages.insertIdempotent({
          conversationId: conv.id,
          channel: "telegram",
          externalId: "rollback-msg-1",
          role: "owner",
          content: "should rollback",
        });
        throw new Error("abort transaction");
      }),
    ).rejects.toThrow("abort transaction");

    const afterRollback = await store.messages.listByConversation(conv.id);
    expect(
      afterRollback.find((m) => m.externalId === "rollback-msg-1"),
    ).toBeUndefined();

    const first = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: "idem-msg-1",
      role: "owner",
      content: "find coffee",
    });
    const second = await store.messages.insertIdempotent({
      conversationId: conv.id,
      channel: "telegram",
      externalId: "idem-msg-1",
      role: "owner",
      content: "find coffee",
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.message.id).toBe(first.message.id);
  });

  it("enforces single-use consumeApproved even under concurrent calls", async () => {
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "panel",
      mode: "ai",
      goal: "Approve payment",
      status: "waiting_approval",
      checkpoint: makeCheckpoint("Approve payment"),
    });

    const approval = await store.approvals.create({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "demo.shop",
      summary: "Pay 499",
      tokenHash: `tok-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const approved = await store.approvals.approve(approval.id);
    expect(approved?.status).toBe("approved");

    const [c1, c2] = await Promise.all([
      store.approvals.consumeApproved(approval.id),
      store.approvals.consumeApproved(approval.id),
    ]);

    const winners = [c1, c2].filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.status).toBe("used");

    const third = await store.approvals.consumeApproved(approval.id);
    expect(third).toBeNull();
  });

  it("tasks default to action scope and can be set to lookup", async () => {
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "panel",
      mode: "ai",
      goal: "g",
      status: "running",
      checkpoint: makeCheckpoint("g"),
    });
    expect(task.scope).toBe("action");
    expect((await store.tasks.updateScope(task.id, "lookup"))?.scope).toBe(
      "lookup",
    );
  });

  it("approvals keep their gate decision facts", async () => {
    const conv = await store.conversations.getOrCreateActive("panel", 6);
    const task = await store.tasks.create({
      conversationId: conv.id,
      channel: "panel",
      mode: "ai",
      goal: "facts",
      status: "waiting_approval",
      checkpoint: makeCheckpoint("facts"),
    });
    const record: GateDecisionRecord = {
      session: "lead",
      elementKind: "post_submit",
      href: null,
      formMethod: "post",
      region: "main",
      moneyInPlay: true,
      moneySignals: ["card field cc-number"],
      rule: "money-in-play",
    };
    const a = await store.approvals.create({
      taskId: task.id,
      level: "full",
      step: { action: "click", role: "button", name: "Pay now" },
      site: "demo.shop",
      summary: "Pay",
      tokenHash: `tok-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
      facts: record,
    });
    expect((await store.approvals.get(a.id))?.facts).toEqual(record);
  });

  it("claims outbox rows with SKIP LOCKED and supports retries", async () => {
    const conv = await store.conversations.getOrCreateActive("terminal", 6);
    const due1 = await store.outbox.enqueue({
      conversationId: conv.id,
      channel: "terminal",
      kind: "message",
      payload: { seq: 1 },
      nextAttemptAt: new Date(Date.now() - 10_000),
    });
    const due2 = await store.outbox.enqueue({
      conversationId: conv.id,
      channel: "terminal",
      kind: "message",
      payload: { seq: 2 },
      nextAttemptAt: new Date(Date.now() - 5_000),
    });
    const future = await store.outbox.enqueue({
      conversationId: conv.id,
      channel: "terminal",
      kind: "message",
      payload: { seq: 3 },
      nextAttemptAt: new Date(Date.now() + 60_000),
    });

    // Hold lock on first due row in tx1, then verify tx2 skips it via SKIP LOCKED.
    const c1 = await pool.connect();
    try {
      await c1.query("BEGIN");
      const tx1 = new PgStore(pool, store.scope, c1, 0);
      const claimed1 = await tx1.outbox.claimPending(1);
      expect(claimed1.map((r) => r.id)).toEqual([due1.id]);

      const claimed2 = await store.transaction((tx2) =>
        tx2.outbox.claimPending(10),
      );
      const claimed2Ids = claimed2.map((r) => r.id);
      expect(claimed2Ids).toContain(due2.id);
      expect(claimed2Ids).not.toContain(due1.id);
      expect(claimed2Ids).not.toContain(future.id);
      await c1.query("COMMIT");
    } finally {
      c1.release();
    }

    const sent = await store.outbox.markSent(due1.id);
    expect(sent?.status).toBe("sent");

    const retried = await store.outbox.markRetryOrFailed(
      due2.id,
      new Date(Date.now() + 5_000),
      "temporary error",
    );
    expect(retried?.attempts).toBe(1);
    expect(retried?.status).toBe("pending");
  });

  it("supports FTS search on episodes, knowledge_entries, and skills", async () => {
    const conv = await store.conversations.getOrCreateActive("terminal", 6);
    await store.episodes.create({
      kind: "task",
      conversationId: conv.id,
      channel: "terminal",
      goal: "Order noise cancelling headphones",
      sites: ["demo.shop"],
      status: "done",
      turns: 4,
      durationMs: 2000,
      whatWorked: ["Filtered by wireless category"],
      whatFailed: [],
      summary: "Ordered Sony WH-1000XM5 headphones successfully",
    });

    const epHits = await store.episodes.search("headphones", "task", 5);
    expect(epHits.length).toBeGreaterThanOrEqual(1);
    expect(epHits[0].summary).toContain("headphones");

    await store.skills.create({
      name: "Search and add espresso beans",
      goalPattern: "Buy espresso coffee beans on demo.shop",
      site: "demo.shop",
      parameters: [{ name: "roast", description: "Roast level" }],
      steps: [
        {
          pathPattern: "/search",
          step: { action: "fill", role: "searchbox", name: "Search", value: "{{roast}}" },
        },
      ],
    });

    const skillHits = await store.skills.search("espresso", "demo.shop");
    expect(skillHits.length).toBeGreaterThanOrEqual(1);
    expect(skillHits[0].name).toContain("espresso");

    const kEntry = await store.knowledge.create({
      type: "pitfall",
      site: "demo.shop",
      text: "Promo voucher box requires pressing Enter before Apply button activates.",
      proposedBy: "learner",
    });

    const kFts = await pool.query<{ id: string }>(
      `SELECT id
       FROM knowledge_entries
       WHERE active = true
         AND search_tsv @@ plainto_tsquery('english', $1)
       ORDER BY ts_rank(search_tsv, plainto_tsquery('english', $1)) DESC`,
      ["voucher activates"],
    );
    expect(kFts.rows.map((r) => r.id)).toContain(kEntry.id);
  });

  it("keeps a call's active and standby seconds and cost on its row", async () => {
    await store.calls.upsertCall({ vapiCallId: "live_usage_1", direction: "inbound", status: "in-progress" });
    const row = await store.calls.recordUsage("live_usage_1", {
      provider: "openai_live",
      activeSeconds: 61.5,
      standbySeconds: 30,
      costUsd: 0.0613,
    });
    expect(row).toMatchObject({ voiceProvider: "openai_live", activeSeconds: 61.5, standbySeconds: 30, costUsd: 0.0613 });
    expect(await store.calls.getByVapiCallId("live_usage_1")).toMatchObject({ activeSeconds: 61.5, costUsd: 0.0613 });
  });
});
