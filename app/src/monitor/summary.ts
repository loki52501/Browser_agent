/**
 * Per-trace totals, written when a task's root span ends and rewritten when a late delivery or a
 * resume adds to the trace. Built from the stored spans plus the app rows that survive a restart:
 * the task, its approvals and hand-offs (owner-wait time) and its outbox rows (first update and
 * answer times).
 */
import type { Store } from "../model/store/Store";
import { SPAN_KINDS, type LayerTimes, type SpanRecord, type SpanTokens, type TraceSummary } from "../model/telemetry";
import type { ApprovalRecord, HandoffRecord, OutboxRecord, TaskRecord } from "../model/types";

export interface SummaryInput {
  traceId: string;
  spans: SpanRecord[];
  task: TaskRecord | null;
  approvals: ApprovalRecord[];
  handoffs: HandoffRecord[];
  outbox: OutboxRecord[];
  now: number;
}

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const end = (s: SpanRecord) => s.startedAt + s.durationMs;
const minOf = (xs: Array<number | null>): number | null => {
  const ok = xs.filter((x): x is number => x !== null);
  return ok.length ? Math.min(...ok) : null;
};
const maxOf = (xs: Array<number | null>): number | null => {
  const ok = xs.filter((x): x is number => x !== null);
  return ok.length ? Math.max(...ok) : null;
};

function emptyLayers(): LayerTimes {
  return { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
}

/** The totals of one trace. Pure: the same input always gives the same summary. */
export function summarize(input: SummaryInput): TraceSummary {
  const { spans, task } = input;
  const roots = spans.filter((s) => s.kind === "task").sort((a, b) => a.startedAt - b.startedAt);
  const llm = spans.filter((s) => s.kind === "llm");
  const tools = spans.filter((s) => s.kind === "tool");

  const layerMs = emptyLayers();
  for (const s of spans) {
    // Whole milliseconds, so the layers add up to the work time exactly.
    const storeMs = Math.round(Math.min(s.selfMs, Math.max(0, Number(s.attrs.storeMs ?? 0))));
    layerMs[SPAN_KINDS[s.kind]] += s.selfMs - storeMs;
    layerMs.store += storeMs;
  }
  const workMs = Object.values(layerMs).reduce((a, b) => a + b, 0);

  const tokens: SpanTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costUsd = 0;
  let afterAnswerCostUsd = 0;
  for (const s of llm) {
    if (s.tokens) {
      tokens.input += s.tokens.input;
      tokens.output += s.tokens.output;
      tokens.cacheRead += s.tokens.cacheRead;
      tokens.cacheWrite += s.tokens.cacheWrite;
    }
    if (s.phase === "after_answer") afterAnswerCostUsd += s.costUsd ?? 0;
    else costUsd += s.costUsd ?? 0;
  }

  // The first inbound message: the channel.in that created the task starts a little before its row.
  const startedAt =
    minOf([ms(task?.createdAt), ...spans.filter((s) => s.kind === "channel.in").map((s) => s.startedAt)]) ??
    minOf(spans.map((s) => s.startedAt)) ??
    input.now;
  const runStart = ms(task?.startedAt) ?? startedAt;
  const finishedAt = ms(task?.finishedAt);

  // The answer: the first delivery of a row carrying the task's final status (outbox, or spoken
  // live on the phone); without one, the moment the task finished.
  const finalSent = input.outbox.filter((r) => typeof r.payload.status === "string").map((r) => ms(r.sentAt));
  const finalSpoken = spans.filter((s) => s.kind === "channel.out" && s.attrs.final === true && s.status === "ok").map(end);
  const answerAt = minOf([...finalSent, ...finalSpoken]) ?? finishedAt;
  // The first update: any message to the owner after the run started (not the routing reply).
  const updates = input.outbox.filter((r) => (ms(r.createdAt) ?? 0) >= runStart).map((r) => ms(r.sentAt));
  const spoken = spans.filter((s) => s.kind === "channel.out" && s.attrs.live === true && s.status === "ok").map(end);
  const firstUpdateAt = minOf([...updates, ...spoken, answerAt]);
  const lastDelivery = maxOf([...input.outbox.map((r) => ms(r.sentAt)), ...spans.filter((s) => s.kind === "channel.out" && s.status === "ok").map(end)]);
  const endedAt = maxOf([finishedAt, lastDelivery, ...(finishedAt === null ? [] : spans.map(end))]);

  let ownerWaitMs = 0;
  for (const a of input.approvals) ownerWaitMs += Math.max(0, (ms(a.resolvedAt) ?? ms(a.usedAt) ?? input.now) - (ms(a.createdAt) ?? input.now));
  for (const h of input.handoffs) ownerWaitMs += Math.max(0, (ms(h.resolvedAt) ?? input.now) - (ms(h.createdAt) ?? input.now));
  for (const s of spans) if (s.kind === "wait" && s.name === "question") ownerWaitMs += s.durationMs;

  const stamp = roots[0]?.attrs ?? {};
  const channelIn = spans.find((s) => s.kind === "channel.in");
  return {
    traceId: input.traceId,
    // The task's user when there is a task; otherwise whoever the trace's spans were recorded for.
    userId: task?.userId ?? spans.find((s) => s.userId !== null)?.userId ?? null,
    taskId: task?.id ?? null,
    channel: task?.channel ?? ((channelIn?.attrs.channel as TraceSummary["channel"]) ?? null),
    goal: task?.goal ?? roots[0]?.name ?? "",
    status: task?.status ?? "unknown",
    startedAt,
    endedAt,
    wallMs: Math.max(0, (endedAt ?? input.now) - startedAt),
    workMs,
    queueMs: Math.max(0, runStart - startedAt),
    firstUpdateMs: firstUpdateAt === null ? null : Math.max(0, firstUpdateAt - startedAt),
    answerMs: answerAt === null ? null : Math.max(0, answerAt - startedAt),
    ownerWaitMs: Math.round(ownerWaitMs),
    layerMs,
    llmCalls: llm.length,
    toolCalls: tools.length,
    toolErrors: tools.filter((s) => s.status === "error").length,
    tokens,
    costUsd,
    afterAnswerCostUsd,
    turns: Math.max(task?.turnCount ?? 0, llm.filter((s) => s.name === "loop").length),
    helpers: spans.filter((s) => s.kind === "helper").length,
    scripts: spans.filter((s) => s.kind === "script").length,
    gateBlocks: spans.filter((s) => s.kind === "gate" && s.status === "blocked").length,
    approvals: input.approvals.length,
    handoffs: input.handoffs.length,
    codeVersion: typeof stamp.codeVersion === "string" ? stamp.codeVersion : "",
    settingsHash: typeof stamp.settingsHash === "string" ? stamp.settingsHash : "",
    settings: (stamp.settings as Record<string, unknown> | undefined) ?? {},
  };
}

/**
 * Spans whose parent was lost in a restart (it was open when the process stopped) hang under the
 * root of the run that resumed the trace, marked `reattached`. Read-time only: rows are not changed.
 */
export function reattachOrphans(spans: SpanRecord[]): SpanRecord[] {
  const ids = new Set(spans.map((s) => s.spanId));
  const roots = spans.filter((s) => s.kind === "task").sort((a, b) => a.startedAt - b.startedAt);
  if (roots.length === 0) return spans;
  return spans.map((s) => {
    if (s.parentSpanId === null || ids.has(s.parentSpanId)) return s;
    const root = roots.find((r) => r.startedAt >= s.startedAt) ?? roots[roots.length - 1];
    return { ...s, parentSpanId: root.spanId, attrs: { ...s.attrs, reattached: true } };
  });
}

/** How long after a summary a late delivery still rewrites it. */
const LATE_WINDOW_MS = 15 * 60_000;
const LATE_DEBOUNCE_MS = 2_000;

/** Writes a trace's summary when its task root ends, and again after a late delivery. */
export class Summarizer {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout> | null>();
  private readonly summarizedAt = new Map<string, number>();
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      store: Store;
      /** Writes the recorder's queue, so the trace's newest spans are stored first. */
      flush: () => Promise<void>;
      onSummary?: (summary: TraceSummary) => void;
      onError?: () => void;
      now?: () => number;
    },
  ) {}

  rootEnded(traceId: string): void {
    this.summarizedAt.set(traceId, this.now());
    this.schedule(traceId, 0);
  }

  /** A span that lands after its task's root ended (the answer's delivery, most often) rewrites the summary. */
  spanRecorded(span: SpanRecord): void {
    if (span.kind === "task") return;
    const at = this.summarizedAt.get(span.traceId);
    if (at !== undefined && this.now() - at < LATE_WINDOW_MS) this.schedule(span.traceId, LATE_DEBOUNCE_MS);
  }

  /** Writes every summary still waiting (tests, shutdown, the report script). */
  async flush(): Promise<void> {
    const waiting = [...this.pending.entries()];
    for (const [traceId, timer] of waiting) {
      if (timer) clearTimeout(timer);
      this.pending.delete(traceId);
      this.enqueue(traceId);
    }
    await this.running;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private schedule(traceId: string, delayMs: number): void {
    const existing = this.pending.get(traceId);
    if (existing) clearTimeout(existing);
    if (delayMs === 0) {
      this.pending.delete(traceId);
      this.enqueue(traceId);
      return;
    }
    const timer = setTimeout(() => {
      this.pending.delete(traceId);
      this.enqueue(traceId);
    }, delayMs);
    timer.unref?.();
    this.pending.set(traceId, timer);
  }

  /** One summary at a time, in order. */
  private enqueue(traceId: string): void {
    this.running = this.running.then(() => this.write(traceId));
  }

  private async write(traceId: string): Promise<void> {
    try {
      await this.deps.flush();
      const { store } = this.deps;
      const spans = await store.telemetry.listSpans(traceId);
      if (!spans.some((s) => s.kind === "task")) return;
      const task = await store.tasks.get(traceId);
      const waits = task ? await store.telemetry.taskWaits(task.id) : { approvals: [], handoffs: [] };
      const outbox = task ? await store.outbox.listByTask(task.id) : [];
      const summary = summarize({ traceId, spans, task, approvals: waits.approvals, handoffs: waits.handoffs, outbox, now: this.now() });
      await store.telemetry.upsertSummary(summary);
      this.deps.onSummary?.(summary);
    } catch {
      this.deps.onError?.();
    }
  }
}
