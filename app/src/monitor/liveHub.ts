/**
 * What runs now, from memory: the last 2,000 span events, sent to browsers over SSE. It also
 * knows which task traces are open (their root started and has not ended) and what each helper
 * is doing, for the console's helper cards. Nothing here is stored.
 */
import type { LiveEvent } from "./api";
import type { SpanRecord, TraceSummary } from "../model/telemetry";

const KEEP = 2_000;

type HelperEvent = Extract<LiveEvent, { type: "helper" }>;

/**
 * A live event as the hub keeps it: a helper's screenshot is a file here, and becomes a URL only
 * where the screenshot folder is known (the read API).
 */
export type HubEvent = Exclude<LiveEvent, HelperEvent> | (Omit<HelperEvent, "screenshotUrl"> & { screenshot: string | null });

export interface LiveHubEntry {
  seq: number;
  event: HubEvent;
}

export class LiveHub {
  private readonly events: LiveHubEntry[] = [];
  private readonly listeners = new Set<(entry: LiveHubEntry) => void>();
  private readonly openTraces = new Set<string>();
  private seq = 0;

  spanStarted(span: SpanRecord): void {
    if (span.kind === "task") this.openTraces.add(span.traceId);
    this.publish({
      type: "span-start",
      spanId: span.spanId,
      traceId: span.traceId,
      parentSpanId: span.parentSpanId,
      kind: span.kind,
      name: span.name,
      agent: span.agent,
      startedAt: span.startedAt,
    });
    if (span.kind === "helper") this.helper(span, "running", null);
    else if (span.agent.startsWith("helper-") && span.kind === "tool") this.helper(span, "running", span.name);
  }

  spanEnded(span: SpanRecord): void {
    if (span.kind === "task") this.openTraces.delete(span.traceId);
    this.publish({ type: "span", span });
    if (span.kind === "helper") this.helper(span, String(span.attrs.status ?? span.status), null);
    else if (span.agent.startsWith("helper-") && span.kind === "tool" && typeof span.attrs.screenshot === "string") {
      this.helper(span, "running", span.name, span.attrs.screenshot);
    }
  }

  traceSummarized(summary: TraceSummary): void {
    this.publish({ type: "trace", summary });
  }

  isOpen(traceId: string): boolean {
    return this.openTraces.has(traceId);
  }

  /** The newest open task trace, for the Overview's "live" corner. */
  activeTraceId(): string | null {
    return [...this.openTraces].pop() ?? null;
  }

  /** Events after `since` (a sequence number), oldest first. */
  backlog(since = 0): LiveHubEntry[] {
    return this.events.filter((e) => e.seq > since);
  }

  subscribe(listener: (entry: LiveHubEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private helper(span: SpanRecord, status: string, step: string | null, screenshot: string | null = null): void {
    this.publish({
      type: "helper",
      traceId: span.traceId,
      agent: span.agent,
      brief: typeof span.attrs.brief === "string" ? span.attrs.brief : "",
      status,
      step,
      screenshot,
    });
  }

  private publish(event: HubEvent): void {
    const entry = { seq: ++this.seq, event };
    this.events.push(entry);
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // A slow or closed browser never stops the feed.
      }
    }
  }
}
