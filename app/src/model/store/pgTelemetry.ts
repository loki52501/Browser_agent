/**
 * The only SQL for CATScan telemetry (migration 006). Writes are idempotent so a retried batch
 * never doubles a row: a span already stored is skipped, a payload is touched (a shared prompt
 * blob stays alive while calls use it), and metric points of the same name and minute add up.
 */
import type { QueryResult, QueryResultRow } from "pg";
import type { UserId } from "../accounts";
import type { ApprovalRecord, HandoffRecord } from "../types";
import type { MetricPoint, SpanLayer, SpanPayload, SpanRecord, SpanStatus, TraceSummary } from "../telemetry";
import type { Store, WriteTelemetryInput } from "./Store";

type Row = Record<string, unknown>;
type Query = <R extends QueryResultRow = Row>(text: string, values?: unknown[]) => Promise<QueryResult<R>>;

/** Rows per INSERT: 26 span columns x 400 rows stays far under Postgres's 65,535 parameters. */
const CHUNK = 400;

/** Tables that hold one user's harness (migration 010): their row counts are the user's own. */
const HARNESS_TABLES = new Set([
  "conversations", "tasks", "messages", "llm_calls", "tool_calls", "approvals", "handoffs", "calls", "outbox",
  "episodes", "knowledge_entries", "knowledge_history", "skills", "persona_facts", "persona_preferences",
  "retrieval_logs", "trace_spans", "trace_summaries",
]);

function ms(value: unknown): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function placeholders(rows: number, cols: number, casts: Record<number, string> = {}): string {
  const out: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < cols; c++) cells.push(`$${r * cols + c + 1}${casts[c] ?? ""}`);
    out.push(`(${cells.join(", ")})`);
  }
  return out.join(", ");
}

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

const SPAN_COLUMNS = `span_id, trace_id, parent_span_id, kind, layer, name, agent, phase, status, error,
  started_at, duration_ms, self_ms, model, provider_id, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, cost_usd, site, ref_table, ref_id, attrs, has_payload, user_id`;

function spanValues(s: SpanRecord): unknown[] {
  return [
    s.spanId,
    s.traceId,
    s.parentSpanId,
    s.kind,
    s.layer,
    s.name,
    s.agent,
    s.phase,
    s.status,
    s.error,
    new Date(s.startedAt),
    Math.round(s.durationMs),
    Math.round(s.selfMs),
    s.model,
    s.providerId,
    s.tokens?.input ?? null,
    s.tokens?.output ?? null,
    s.tokens?.cacheRead ?? null,
    s.tokens?.cacheWrite ?? null,
    s.costUsd,
    s.site,
    s.ref?.table ?? null,
    s.ref?.id ?? null,
    JSON.stringify(s.attrs ?? {}),
    s.hasPayload,
    s.userId,
  ];
}

function userIdOf(row: Row): UserId | null {
  return row.user_id === null || row.user_id === undefined ? null : (String(row.user_id) as UserId);
}

/** The summary JSON as written, with its owner from the column. */
function mapSummary(row: Row): TraceSummary {
  return { ...(row.summary as TraceSummary), userId: userIdOf(row) };
}

export function mapSpan(row: Row): SpanRecord {
  return {
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    userId: userIdOf(row),
    parentSpanId: row.parent_span_id === null ? null : String(row.parent_span_id),
    kind: row.kind as SpanRecord["kind"],
    layer: row.layer as SpanLayer,
    name: String(row.name),
    agent: row.agent as SpanRecord["agent"],
    phase: row.phase as SpanRecord["phase"],
    status: row.status as SpanStatus,
    error: row.error === null ? null : String(row.error),
    startedAt: ms(row.started_at),
    durationMs: Number(row.duration_ms),
    selfMs: Number(row.self_ms),
    model: row.model === null ? null : String(row.model),
    providerId: row.provider_id === null ? null : String(row.provider_id),
    tokens:
      row.input_tokens === null
        ? null
        : {
            input: Number(row.input_tokens),
            output: Number(row.output_tokens ?? 0),
            cacheRead: Number(row.cache_read_tokens ?? 0),
            cacheWrite: Number(row.cache_write_tokens ?? 0),
          },
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    site: row.site === null ? null : String(row.site),
    ref: row.ref_table === null ? null : ({ table: row.ref_table, id: String(row.ref_id) } as SpanRecord["ref"]),
    attrs: (row.attrs ?? {}) as Record<string, unknown>,
    hasPayload: Boolean(row.has_payload),
  };
}

function mapPayload(row: Row): SpanPayload {
  return {
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    input: row.input ?? null,
    output: row.output ?? null,
    inputBytes: Number(row.input_bytes),
    outputBytes: Number(row.output_bytes),
  };
}

/** Metric points of one batch merged by name and minute: one INSERT may touch a row only once. */
function mergeMetrics(points: MetricPoint[]): MetricPoint[] {
  const merged = new Map<string, MetricPoint>();
  for (const p of points) {
    const key = `${p.name}\u0000${p.minute}`;
    const prev = merged.get(key);
    merged.set(key, prev ? { ...prev, value: prev.value + p.value, count: prev.count + p.count } : { ...p });
  }
  return [...merged.values()];
}

/** The last write of a payload id in a batch wins: one INSERT may touch a row only once. */
function lastPayloadById(payloads: WriteTelemetryInput["payloads"]): WriteTelemetryInput["payloads"] {
  return [...new Map(payloads.map((p) => [p.spanId, p])).values()];
}

/** A page cursor: the start time and trace id of the last row shown (rows sort newest first). */
export function encodeCursor(s: Pick<TraceSummary, "startedAt" | "traceId">): string {
  return `${s.startedAt}~${s.traceId}`;
}

export function decodeCursor(cursor: string | null | undefined): { startedAt: number; traceId: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf("~");
  const startedAt = Number(cursor.slice(0, i));
  return i > 0 && Number.isFinite(startedAt) ? { startedAt, traceId: cursor.slice(i + 1) } : null;
}

/** `rows` holds up to limit + 1 rows: the extra one says whether there is a next page. */
export function pageOf(rows: TraceSummary[], limit: number): { items: TraceSummary[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit && items.length > 0 ? encodeCursor(items[items.length - 1]) : null };
}

export function createPgTelemetry(
  query: Query,
  map: { approval: (row: Row) => ApprovalRecord; handoff: (row: Row) => HandoffRecord },
): Store["telemetry"] {
  return {
    write: async (input) => {
      for (const batch of chunks(input.spans)) {
        await query(
          `INSERT INTO trace_spans (${SPAN_COLUMNS}) VALUES ${placeholders(batch.length, 26, { 23: "::jsonb", 25: "::uuid" })}
           ON CONFLICT (span_id) DO NOTHING`,
          batch.flatMap(spanValues),
        );
      }
      for (const batch of chunks(lastPayloadById(input.payloads))) {
        await query(
          `INSERT INTO trace_payloads (span_id, trace_id, input, output, input_bytes, output_bytes, created_at)
           VALUES ${placeholders(batch.length, 7, { 2: "::jsonb", 3: "::jsonb" })}
           ON CONFLICT (span_id) DO UPDATE SET created_at = GREATEST(trace_payloads.created_at, EXCLUDED.created_at)`,
          batch.flatMap((p) => [
            p.spanId,
            p.traceId,
            json(p.input),
            json(p.output),
            p.inputBytes,
            p.outputBytes,
            new Date(p.createdAt ?? Date.now()),
          ]),
        );
      }
      for (const batch of chunks(mergeMetrics(input.metrics))) {
        await query(
          `INSERT INTO monitor_metrics (name, minute, value, count) VALUES ${placeholders(batch.length, 4)}
           ON CONFLICT (name, minute) DO UPDATE
             SET value = monitor_metrics.value + EXCLUDED.value, count = monitor_metrics.count + EXCLUDED.count`,
          batch.flatMap((p) => [p.name, new Date(p.minute), p.value, p.count]),
        );
      }
    },

    listSpans: async (traceId) => {
      const res = await query(`SELECT * FROM trace_spans WHERE trace_id = $1 AND user_id = :user ORDER BY started_at, span_id`, [traceId]);
      return res.rows.map(mapSpan);
    },

    querySpans: async (q) => {
      const values: unknown[] = [new Date(q.from), new Date(q.to)];
      let kinds = "";
      if (q.kinds && q.kinds.length > 0) {
        values.push(q.kinds);
        kinds = ` AND kind = ANY($${values.length}::text[])`;
      }
      values.push(q.limit);
      const res = await query(
        `SELECT * FROM trace_spans WHERE started_at >= $1 AND started_at < $2${kinds} AND user_id = :user
         ORDER BY started_at, span_id LIMIT $${values.length}`,
        values,
      );
      return res.rows.map(mapSpan);
    },

    stats: async ({ from, to }) => {
      const tables = await query(
        `SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND n.nspname = current_schema() ORDER BY c.relname`,
      );
      const names = tables.rows.map((r) => String(r.name)).filter((n) => /^[a-z_][a-z0-9_]*$/.test(n));
      const counts = names.length
        ? await query(names.map((n) => `SELECT '${n}' AS name, count(*)::bigint AS rows FROM ${n}${HARNESS_TABLES.has(n) ? " WHERE user_id = :user" : ""}`).join(" UNION ALL "))
        : { rows: [] as Row[] };
      const rowsOf = new Map(counts.rows.map((r) => [String(r.name), Number(r.rows)]));
      const bytesOf = new Map(tables.rows.map((r) => [String(r.name), Number(r.bytes)]));
      const pending = await query(`SELECT count(*)::bigint AS n FROM outbox WHERE status = 'pending' AND user_id = :user`);
      const retrievals = await query(
        `SELECT tokens_used, jsonb_array_length(packed_ids) AS packed FROM retrieval_logs
         WHERE created_at >= $1 AND created_at < $2 AND user_id = :user ORDER BY created_at DESC LIMIT 5000`,
        [new Date(from), new Date(to)],
      );
      const oldest = await query(`SELECT min(started_at) AS t FROM trace_spans WHERE user_id = :user`);
      return {
        tables: names.map((n) => ({ table: n, rows: rowsOf.get(n) ?? 0, bytes: bytesOf.get(n) ?? 0 })),
        outboxPending: Number(pending.rows[0]?.n ?? 0),
        retrievals: retrievals.rows.map((r) => ({ totalTokens: Number(r.tokens_used), packed: Number(r.packed) })),
        telemetry: {
          spans: rowsOf.get("trace_spans") ?? 0,
          payloads: rowsOf.get("trace_payloads") ?? 0,
          bytes: ["trace_spans", "trace_payloads", "trace_summaries", "monitor_metrics"].reduce((n, t) => n + (bytesOf.get(t) ?? 0), 0),
          oldestSpan: oldest.rows[0]?.t ? ms(oldest.rows[0].t) : null,
        },
      };
    },

    getSpan: async (spanId) => {
      const res = await query(`SELECT * FROM trace_spans WHERE span_id = $1 AND user_id = :user`, [spanId]);
      return res.rows[0] ? mapSpan(res.rows[0]) : null;
    },

    getPayload: async (id) => {
      // A shared blob (system prompt, tool list) is found by its content hash, which only a payload
      // that uses it gives out; a span's payload is shown to the user whose trace it is.
      const res = id.startsWith("sha256:")
        ? await query(`SELECT * FROM trace_payloads WHERE span_id = $1 AND trace_id = ''`, [id])
        : await query(
            `SELECT p.* FROM trace_payloads p
             WHERE p.span_id = $1
               AND EXISTS (SELECT 1 FROM trace_spans s WHERE s.trace_id = p.trace_id AND s.user_id = :user)`,
            [id],
          );
      return res.rows[0] ? mapPayload(res.rows[0]) : null;
    },

    upsertSummary: async (s) => {
      await query(
        `INSERT INTO trace_summaries
           (trace_id, task_id, channel, status, started_at, ended_at, code_version, settings_hash, wall_ms, cost_usd, summary, user_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::uuid, now())
         ON CONFLICT (trace_id) DO UPDATE SET
           task_id = EXCLUDED.task_id, channel = EXCLUDED.channel, status = EXCLUDED.status,
           started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, code_version = EXCLUDED.code_version,
           settings_hash = EXCLUDED.settings_hash, wall_ms = EXCLUDED.wall_ms, cost_usd = EXCLUDED.cost_usd,
           summary = EXCLUDED.summary, updated_at = now()
         WHERE trace_summaries.user_id = :user`,
        [
          s.traceId,
          s.taskId,
          s.channel,
          s.status,
          new Date(s.startedAt),
          s.endedAt === null ? null : new Date(s.endedAt),
          s.codeVersion,
          s.settingsHash,
          Math.round(s.wallMs),
          s.costUsd,
          JSON.stringify(s),
          s.userId,
        ],
      );
    },

    getSummary: async (traceId) => {
      const res = await query(`SELECT summary, user_id FROM trace_summaries WHERE trace_id = $1 AND user_id = :user`, [traceId]);
      return res.rows[0] ? mapSummary(res.rows[0]) : null;
    },

    listSummaries: async (q) => {
      const where = ["started_at >= $1", "started_at < $2", "user_id = :user"];
      const values: unknown[] = [new Date(q.from), new Date(q.to)];
      const add = (sql: string, value: unknown) => {
        values.push(value);
        where.push(sql.replace("?", `$${values.length}`));
      };
      if (q.status) add("status = ?", q.status);
      if (q.channel) add("channel = ?", q.channel);
      if (q.codeVersion) add("code_version = ?", q.codeVersion);
      if (q.settingsHash) add("settings_hash = ?", q.settingsHash);
      if (q.q) add("summary->>'goal' ILIKE ?", `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const cursor = decodeCursor(q.cursor);
      if (cursor) {
        values.push(new Date(cursor.startedAt), cursor.traceId);
        where.push(`(started_at, trace_id) < ($${values.length - 1}, $${values.length})`);
      }
      values.push(q.limit + 1);
      const res = await query(
        `SELECT summary, user_id FROM trace_summaries WHERE ${where.join(" AND ")}
         ORDER BY started_at DESC, trace_id DESC LIMIT $${values.length}`,
        values,
      );
      const rows = res.rows.map(mapSummary);
      return pageOf(rows, q.limit);
    },

    listMetrics: async ({ from, to }) => {
      const res = await query(
        `SELECT name, minute, value, count FROM monitor_metrics WHERE minute >= $1 AND minute < $2 ORDER BY minute, name`,
        [new Date(from), new Date(to)],
      );
      return res.rows.map((r) => ({ name: String(r.name), minute: ms(r.minute), value: Number(r.value), count: Number(r.count) }));
    },

    taskWaits: async (taskId) => {
      const approvals = await query(`SELECT * FROM approvals WHERE task_id = $1 AND user_id = :user ORDER BY created_at`, [taskId]);
      const handoffs = await query(`SELECT * FROM handoffs WHERE task_id = $1 AND user_id = :user ORDER BY created_at`, [taskId]);
      return { approvals: approvals.rows.map(map.approval), handoffs: handoffs.rows.map(map.handoff) };
    },

    deleteBefore: async (cut) => {
      const spans = await query(`DELETE FROM trace_spans WHERE started_at < $1 AND user_id = :user`, [cut.spans]);
      const payloads = await query(`DELETE FROM trace_payloads WHERE created_at < $1`, [cut.payloads]);
      const metrics = await query(`DELETE FROM monitor_metrics WHERE minute < $1`, [cut.metrics]);
      return { spans: spans.rowCount ?? 0, payloads: payloads.rowCount ?? 0, metrics: metrics.rowCount ?? 0 };
    },
  };
}
