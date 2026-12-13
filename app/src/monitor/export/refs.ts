/**
 * What CATScan shows for a span by reading the app row it points at (a tool call's arguments and
 * result, the message that went out, the approval that was asked for), read the same way for
 * the TraceRoot copy. A task's root span gets the task's goal, outcome and final summary.
 */
import type { Store } from "../../model/store/Store";
import type { SpanRecord } from "../../model/telemetry";
import { scrub } from "../scrub";

export interface ResolvedSpan {
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
}

export type SpanResolver = (span: SpanRecord) => Promise<ResolvedSpan | null>;

function clean(resolved: ResolvedSpan): ResolvedSpan {
  return {
    ...(resolved.input === undefined ? {} : { input: scrub(resolved.input).value }),
    ...(resolved.output === undefined ? {} : { output: scrub(resolved.output).value }),
    ...(resolved.metadata ? { metadata: resolved.metadata } : {}),
  };
}

export function storeResolver(store: Store): SpanResolver {
  return async (span) => {
    if (span.kind === "task") {
      const task = await store.tasks.get(span.traceId);
      if (!task) return null;
      return clean({
        input: task.goal,
        output: task.summary ?? task.pendingQuestion ?? undefined,
        metadata: { taskStatus: task.status, channel: task.channel, mode: task.mode, turnCount: task.turnCount, consecutiveFailedTurns: task.consecutiveFailedTurns },
      });
    }
    const ref = span.ref;
    if (!ref) return null;
    if (ref.table === "tool_calls") {
      const row = await store.toolCalls.get(ref.id);
      if (!row) return null;
      return clean({
        input: row.args,
        output: row.resultText,
        metadata: { isError: row.isError, ...(row.screenshotPath ? { screenshotPath: row.screenshotPath } : {}), ...(row.parentToolCallId ? { parentToolCallId: row.parentToolCallId } : {}) },
      });
    }
    if (ref.table === "outbox") {
      const row = (await store.outbox.listByTask(span.traceId)).find((r) => r.id === ref.id);
      if (!row) return null;
      return clean({ output: row.payload, metadata: { outboxKind: row.kind, outboxStatus: row.status, attempts: row.attempts, ...(row.lastError ? { lastError: row.lastError } : {}) } });
    }
    if (ref.table === "approvals" || ref.table === "handoffs") {
      const waits = await store.telemetry.taskWaits(span.traceId);
      const approval = waits.approvals.find((r) => r.id === ref.id);
      if (approval) return clean({ input: { asked: approval.summary, site: approval.site, level: approval.level }, output: approval.status });
      const handoff = waits.handoffs.find((r) => r.id === ref.id);
      if (handoff) return clean({ input: { reason: handoff.reason }, output: handoff.status });
    }
    return null;
  };
}
