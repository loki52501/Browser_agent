/**
 * Sends a trace CATScan already stored to TraceRoot: its spans, the prompts and replies still
 * kept for them, and its totals. The same spans the live export sends, read back from Postgres.
 */
import type { Store } from "../../model/store/Store";
import type { SpanRecord } from "../../model/telemetry";
import type { PendingPayload } from "../tracer";
import type { TraceRootExporter } from "./traceroot";

/** A stored payload with its shared parts (system prompt, tool list) read back from their blobs. */
async function storedPayload(store: Store, span: SpanRecord): Promise<PendingPayload | null> {
  if (!span.hasPayload) return null;
  const row = await store.telemetry.getPayload(span.spanId);
  if (!row) return null;
  let input: unknown = row.input;
  const shared: Record<string, unknown> = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      const blob = value && typeof value === "object" ? (value as { blob?: unknown }).blob : undefined;
      if (typeof blob === "string" && blob.startsWith("sha256:")) {
        const part = await store.telemetry.getPayload(blob);
        if (part) shared[key] = part.input;
      } else {
        rest[key] = value;
      }
    }
    input = rest;
  }
  return { input, output: row.output, approxBytes: row.inputBytes + row.outputBytes, ...(Object.keys(shared).length ? { shared } : {}) };
}

/** Queues one stored trace on the exporter; returns the number of spans. The caller flushes. */
export async function exportStoredTrace(store: Store, exporter: TraceRootExporter, traceId: string): Promise<number> {
  const spans = await store.telemetry.listSpans(traceId);
  if (spans.length === 0) return 0;
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const depth = (s: SpanRecord): number => {
    let d = 0;
    for (let p = s.parentSpanId; p && byId.has(p) && d < 64; p = byId.get(p)!.parentSpanId) d++;
    return d;
  };
  for (const span of spans) exporter.started(span);
  // Children first, as they end in a live run, so each still finds its ancestors' names.
  for (const span of [...spans].sort((a, b) => depth(b) - depth(a))) exporter.push(span, await storedPayload(store, span));
  const summary = await store.telemetry.getSummary(traceId);
  if (summary) exporter.summarized(summary);
  return spans.length;
}
