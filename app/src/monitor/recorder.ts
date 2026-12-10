/**
 * Writes finished spans in batches, off the task's path: every 500 ms, or sooner once 200 are
 * queued. A failed batch is tried once more, then dropped and counted. The queue is capped
 * (10,000 spans, 32 MB of payloads): over the cap payloads go first, then the oldest spans.
 * Nothing here throws to its caller.
 */
import { createHash } from "node:crypto";
import type { WriteTelemetryInput } from "../model/store/Store";
import type { SpanRecord } from "../model/telemetry";
import type { MetricBuffer } from "./metrics";
import { capPayloadSide, scrub } from "./scrub";
import type { PendingPayload } from "./tracer";

export interface PendingSpan {
  span: SpanRecord;
  payload: PendingPayload | null;
}

export interface RecorderOptions {
  write(batch: WriteTelemetryInput): Promise<void>;
  metrics: MetricBuffer;
  flushMs?: number;
  batchSpans?: number;
  maxSpans?: number;
  maxPayloadBytes?: number;
  now?(): number;
}

/** A shared blob is written again after this long, so retention keeps it while calls use it. */
const BLOB_REFRESH_MS = 3600_000;

export class Recorder {
  private queue: PendingSpan[] = [];
  private payloadBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private droppedSpans = 0;
  private readonly blobsWrittenAt = new Map<string, number>();
  private readonly flushMs: number;
  private readonly batchSpans: number;
  private readonly maxSpans: number;
  private readonly maxPayloadBytes: number;
  private readonly now: () => number;

  constructor(private readonly opts: RecorderOptions) {
    this.flushMs = opts.flushMs ?? 500;
    this.batchSpans = opts.batchSpans ?? 200;
    this.maxSpans = opts.maxSpans ?? 10_000;
    this.maxPayloadBytes = opts.maxPayloadBytes ?? 32 * 1024 * 1024;
    this.now = opts.now ?? Date.now;
  }

  /** Spans dropped since start (over the cap, or a batch that failed twice). */
  get dropped(): number {
    return this.droppedSpans;
  }

  get queued(): number {
    return this.queue.length;
  }

  push(item: PendingSpan): void {
    try {
      this.queue.push(item);
      if (item.payload) this.payloadBytes += item.payload.approxBytes;
      this.enforceCaps();
      this.schedule(this.queue.length >= this.batchSpans ? 0 : this.flushMs);
    } catch {
      // Monitoring never fails the task.
    }
  }

  /** Writes everything queued now (and waits for a write already running). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.inflight) await this.inflight;
    while (this.queue.length > 0) {
      this.inflight = this.writeOne();
      await this.inflight;
      this.inflight = null;
    }
    // Metrics with no span to ride on (counters, gauges) still get written.
    const metrics = this.opts.metrics.drain();
    if (metrics.length > 0) await this.writeWithRetry({ spans: [], payloads: [], metrics }, 0);
  }

  /** Flushes with a time limit (shutdown). */
  async stop(timeoutMs = 2_000): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      this.flush(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
        timeout.unref?.();
      }),
    ]);
    if (timeout) clearTimeout(timeout);
  }

  private schedule(delayMs: number): void {
    if (this.inflight) return;
    if (this.timer && delayMs > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inflight = this.writeOne().finally(() => {
        this.inflight = null;
        if (this.queue.length > 0) this.schedule(this.queue.length >= this.batchSpans ? 0 : this.flushMs);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private enforceCaps(): void {
    while (this.payloadBytes > this.maxPayloadBytes) {
      const withPayload = this.queue.find((q) => q.payload !== null);
      if (!withPayload?.payload) break;
      this.payloadBytes -= withPayload.payload.approxBytes;
      withPayload.payload = null;
      withPayload.span.hasPayload = false;
    }
    while (this.queue.length > this.maxSpans) {
      const oldest = this.queue.shift();
      if (oldest?.payload) this.payloadBytes -= oldest.payload.approxBytes;
      this.countDropped(1);
    }
  }

  private countDropped(n: number): void {
    this.droppedSpans += n;
    this.opts.metrics.add("monitor.dropped_spans", n, n);
  }

  private async writeOne(): Promise<void> {
    const items = this.queue.splice(0, this.batchSpans);
    for (const item of items) if (item.payload) this.payloadBytes -= item.payload.approxBytes;
    let batch: WriteTelemetryInput;
    try {
      batch = this.toBatch(items);
    } catch {
      this.countDropped(items.length);
      return;
    }
    await this.writeWithRetry(batch, items.length);
  }

  private async writeWithRetry(batch: WriteTelemetryInput, spanCount: number): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.opts.write(batch);
        return;
      } catch {
        // Tried once more below, then dropped.
      }
    }
    for (const p of batch.payloads) if (p.spanId.startsWith("sha256:")) this.blobsWrittenAt.delete(p.spanId);
    if (spanCount > 0) this.countDropped(spanCount);
  }

  private toBatch(items: PendingSpan[]): WriteTelemetryInput {
    const now = this.now();
    const payloads: WriteTelemetryInput["payloads"] = [];
    for (const { span, payload } of items) {
      if (!payload) continue;
      let input = payload.input;
      for (const [key, value] of Object.entries(payload.shared ?? {})) {
        const id = this.blobId(value, now, payloads);
        input = { ...(input && typeof input === "object" ? input : {}), [key]: { blob: id } };
      }
      const inSide = capPayloadSide(input);
      const outSide = capPayloadSide(payload.output);
      payloads.push({
        spanId: span.spanId,
        traceId: span.traceId,
        input: inSide.value,
        output: outSide.value,
        inputBytes: inSide.bytes,
        outputBytes: outSide.bytes,
        createdAt: now,
      });
    }
    return { spans: items.map((i) => i.span), payloads, metrics: this.opts.metrics.drain() };
  }

  /** The id of a shared part; its row is added to the batch unless written within the hour. */
  private blobId(value: unknown, now: number, payloads: WriteTelemetryInput["payloads"]): string {
    const json = JSON.stringify(value) ?? "null";
    const id = `sha256:${createHash("sha256").update(json).digest("hex")}`;
    const last = this.blobsWrittenAt.get(id);
    if (last === undefined || now - last > BLOB_REFRESH_MS) {
      this.blobsWrittenAt.set(id, now);
      const side = capPayloadSide(scrub(value).value);
      payloads.push({ spanId: id, traceId: "", input: side.value, output: null, inputBytes: side.bytes, outputBytes: 0, createdAt: now });
    }
    return id;
  }
}
