import { describe, expect, it, vi } from "vitest";
import type { WriteTelemetryInput } from "../src/model/store/Store";
import type { UserId } from "../src/model/accounts";
import type { SpanRecord } from "../src/model/telemetry";
import { NOOP_TELEMETRY } from "../src/monitor/Telemetry";
import { MetricBuffer } from "../src/monitor/metrics";
import { costUsd } from "../src/monitor/pricing";
import { Recorder, type PendingSpan } from "../src/monitor/recorder";
import { PAYLOAD_CAP_BYTES, scrub } from "../src/monitor/scrub";
import { Tracer } from "../src/monitor/tracer";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** A tracer on a hand-moved clock whose finished spans land in `spans`. */
function harness(opts: { sinkThrows?: boolean } = {}) {
  let t = 1_000;
  const spans: SpanRecord[] = [];
  const payloads: Array<{ spanId: string; input: unknown; output: unknown }> = [];
  const metrics = new MetricBuffer(() => t);
  const roots: string[] = [];
  const tracer = new Tracer({
    now: () => t,
    metrics,
    price: (model, tokens) => (model === "m1" ? tokens.input * 0.001 + tokens.output * 0.002 : null),
    stamp: () => ({ codeVersion: "abc1234", settingsHash: "h1" }),
    sink: (span, payload) => {
      if (opts.sinkThrows) throw new Error("sink down");
      spans.push(span);
      if (payload) payloads.push({ spanId: span.spanId, input: payload.input, output: payload.output });
    },
    onRootEnd: (traceId) => roots.push(traceId),
  });
  return {
    tracer,
    spans,
    payloads,
    metrics,
    roots,
    at: (ms: number) => {
      t = ms;
    },
    byName: (name: string) => {
      const s = spans.find((x) => x.name === name);
      if (!s) throw new Error(`no span ${name}`);
      return s;
    },
  };
}

describe("tracer", () => {
  it("records a user's trace as theirs, with the channel span that routed to it, and other work as nobody's", async () => {
    const h = harness();
    const mia = "00000000-0000-4000-8000-00000000a11a" as UserId;
    await h.tracer.span({ kind: "channel.in", name: "tap" }, async () => {
      await h.tracer.forUser(mia).span({ kind: "channel.in", name: "routed" }, async () => {
        await h.tracer.span({ kind: "tool", name: "inner" }, async () => undefined);
      });
    });
    await h.tracer.forUser(mia).trace({ traceId: "task-9", name: "Task" }, async () => undefined);
    await h.tracer.span({ kind: "channel.out", name: "poll" }, async () => undefined);
    expect(Object.fromEntries(h.spans.map((s) => [s.name, s.userId]))).toEqual({ inner: mia, routed: mia, tap: mia, Task: mia, poll: null });
  });

  it("nests spans under the trace root and stamps the root with the code version", async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: "task-1", name: "Find seats" }, async () => {
      h.at(10);
      await h.tracer.span({ kind: "tool", name: "act" }, async () => {
        h.at(20);
        await h.tracer.span({ kind: "engine", name: "open" }, async () => {
          h.at(60);
        });
        h.at(70);
      });
      h.at(100);
    });

    const root = h.byName("Find seats");
    const tool = h.byName("act");
    const engine = h.byName("open");
    expect(root).toMatchObject({ kind: "task", layer: "runner", traceId: "task-1", parentSpanId: null, agent: "lead", durationMs: 100, selfMs: 40 });
    expect(root.attrs).toMatchObject({ codeVersion: "abc1234", settingsHash: "h1" });
    expect(tool).toMatchObject({ traceId: "task-1", parentSpanId: root.spanId, layer: "tools", startedAt: 10, durationMs: 60, selfMs: 20 });
    expect(engine).toMatchObject({ traceId: "task-1", parentSpanId: tool.spanId, durationMs: 40, selfMs: 40 });
    expect(h.roots).toEqual(["task-1"]);
  });

  it("counts side-by-side children once in the parent's self time", async () => {
    const h = harness();
    const a = deferred();
    const b = deferred();
    h.at(0);
    const run = h.tracer.trace({ traceId: "t", name: "root" }, async () => {
      h.at(10);
      await Promise.all([
        h.tracer.span({ kind: "helper", name: "helper 1", agent: "helper-1" }, () => a.promise),
        h.tracer.span({ kind: "helper", name: "helper 2", agent: "helper-2" }, () => b.promise),
      ]);
      h.at(100);
    });
    await Promise.resolve();
    h.at(50);
    a.resolve();
    await new Promise((r) => setImmediate(r));
    h.at(70);
    b.resolve();
    await run;

    expect(h.byName("helper 1")).toMatchObject({ durationMs: 40, selfMs: 40, agent: "helper-1" });
    expect(h.byName("helper 2")).toMatchObject({ durationMs: 60, selfMs: 60, agent: "helper-2" });
    // 100 ms, minus the union [10, 70] of the children.
    expect(h.byName("root")).toMatchObject({ durationMs: 100, selfMs: 40 });
  });

  it("marks a throwing fn as an error span and rethrows the same error", async () => {
    const h = harness();
    const boom = new Error("model overloaded");
    await expect(
      h.tracer.trace({ traceId: "t", name: "root" }, () =>
        h.tracer.span({ kind: "llm", name: "loop" }, async () => {
          throw boom;
        })
      )
    ).rejects.toBe(boom);
    expect(h.byName("loop")).toMatchObject({ status: "error", error: "model overloaded" });
    expect(h.byName("root")).toMatchObject({ status: "error" });
  });

  it("calls fn at once, so code that registers a waiter before its first await still does", () => {
    const h = harness();
    let ran = false;
    void h.tracer.span({ kind: "wait", name: "approval" }, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    let noopRan = false;
    void NOOP_TELEMETRY.span({ kind: "wait", name: "approval" }, async () => {
      noopRan = true;
    });
    expect(noopRan).toBe(true);
  });

  it("prices a model call from its model and tokens", async () => {
    const h = harness();
    await h.tracer.span({ kind: "llm", name: "helper.turn" }, async (s) => {
      s.update({ model: "m1", tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } });
    });
    await h.tracer.span({ kind: "llm", name: "unpriced" }, async (s) => {
      s.update({ model: "m2", tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } });
    });
    expect(h.byName("helper.turn").costUsd).toBeCloseTo(1.2, 10);
    expect(h.byName("unpriced").costUsd).toBeNull();
  });

  it("counts, and does not store, spans under minMs or outside a trace when asked", async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: "t", name: "root" }, async () => {
      await h.tracer.span({ kind: "engine", name: "url", minMs: 25 }, async () => {
        h.at(10);
      });
      await h.tracer.span({ kind: "engine", name: "snapshot", minMs: 25 }, async () => {
        h.at(50);
      });
    });
    await h.tracer.span({ kind: "engine", name: "screenshotBuffer", inTraceOnly: true }, async () => {});

    expect(h.spans.map((s) => s.name).sort()).toEqual(["root", "snapshot"]);
    // The short command's 10 ms stays in the root's own time.
    expect(h.byName("root")).toMatchObject({ durationMs: 50, selfMs: 10 });
    const counted = h.metrics.drain().map((p) => [p.name, p.count]);
    expect(counted).toEqual(expect.arrayContaining([["engine.short.url", 1], ["engine.untraced.screenshotBuffer", 1]]));
  });

  it("moves a span and its trace mates to the task's trace once routing names it", async () => {
    const h = harness();
    await h.tracer.span({ kind: "channel.edge", name: "telegram message" }, () =>
      h.tracer.span({ kind: "channel.in", name: "telegram" }, async (s) => {
        s.set({ routing: "started_task" });
        h.tracer.joinTrace("task-9");
      })
    );
    expect(h.byName("telegram").traceId).toBe("task-9");
    expect(h.byName("telegram message").traceId).toBe("task-9");
    expect(h.byName("telegram").parentSpanId).toBe(h.byName("telegram message").spanId);
  });

  it("opens a span at the root of a named trace, whatever runs around it", async () => {
    const h = harness();
    await h.tracer.trace({ traceId: "task-a", name: "root a" }, () =>
      h.tracer.span({ kind: "channel.out", name: "telegram", traceId: "task-b", agent: "system" }, async () => {})
    );
    expect(h.byName("telegram")).toMatchObject({ traceId: "task-b", parentSpanId: null, agent: "system" });
  });

  it("tags calls made after the answer and records finished spans under the current one", async () => {
    const h = harness();
    h.at(0);
    await h.tracer.trace({ traceId: "t", name: "root" }, async () => {
      await h.tracer.phase("after_answer", () => h.tracer.span({ kind: "llm", name: "episode.task" }, async () => {}));
      h.tracer.record({ kind: "call", name: "phone", startedAt: 0, endedAt: 30, attrs: { answered: "live" } });
      h.at(40);
    });
    expect(h.byName("episode.task").phase).toBe("after_answer");
    expect(h.byName("phone")).toMatchObject({ durationMs: 30, selfMs: 30, parentSpanId: h.byName("root").spanId });
    expect(h.byName("root")).toMatchObject({ phase: "answer", selfMs: 10 });
  });

  it("never lets its own failure reach the task", async () => {
    const h = harness({ sinkThrows: true });
    const value = await h.tracer.trace({ traceId: "t", name: "root" }, () =>
      h.tracer.span({ kind: "tool", name: "act" }, async (s) => {
        s.set({ circular: undefined });
        s.payload({ input: { a: 1 } });
        h.tracer.event("resumed");
        h.tracer.count("x", 1);
        return 42;
      })
    );
    expect(value).toBe(42);
  });

  it("keeps payloads scrubbed and apart from the span", async () => {
    const h = harness();
    await h.tracer.span({ kind: "tool", name: "observe", agent: "helper-1" }, async (s) => {
      s.payload({ input: { query: "seats" }, output: [{ type: "image", mediaType: "image/png", base64Data: "AAAA".repeat(100) }] });
    });
    expect(h.byName("observe").hasPayload).toBe(true);
    expect(h.payloads[0].output).toEqual([{ type: "image", bytes: 300, mediaType: "image/png" }]);
  });
});

describe("scrub", () => {
  it("turns images into references, nested in tool results too", () => {
    const value = {
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "x", content: [{ type: "text", text: "page" }, { type: "image", mediaType: "image/jpeg", base64Data: "QUJD" }] }],
        },
      ],
      snapshot: { url: "https://a.example", screenshotBase64: "QUJDRA==" },
      dataUrl: "data:image/png;base64,QUJDRA==",
    };
    const out = scrub(value).value as typeof value;
    expect(out.messages[0].content[0]).toEqual({
      type: "tool_result",
      toolUseId: "x",
      content: [{ type: "text", text: "page" }, { type: "image", bytes: 3, mediaType: "image/jpeg" }],
    });
    expect(out.snapshot).toEqual({ url: "https://a.example", screenshotBase64: { type: "image", bytes: 4 } });
    expect(out.dataUrl).toBe("[image 4 bytes]");
    expect(JSON.stringify(out)).not.toContain("QUJD");
  });

  it("removes the token from approval and portal links", () => {
    // The runner's own formats: /approve/<approval id>?token=<token> and /portal/<token>.
    const text = "Approve at https://x.ts.net/approve/4f1e-9a?token=AbC123-_tok&x=1 or open http://127.0.0.1:4200/portal/zzTOKENzz.";
    expect(scrub(text).value).toBe("Approve at https://x.ts.net/approve/4f1e-9a?token=…&x=1 or open http://127.0.0.1:4200/portal/….");
  });

  it("removes API keys and bearer tokens", () => {
    const text = "key sk-ant-api03-AbCdEf_123 and Authorization: Bearer abc.def.ghi";
    const out = String(scrub(text).value);
    expect(out).not.toContain("AbCdEf_123");
    expect(out).not.toContain("abc.def.ghi");
  });

  it("leaves the caller's object untouched", () => {
    const value = { content: [{ type: "image", mediaType: "image/png", base64Data: "QUJD" }] };
    scrub(value);
    expect(value.content[0].base64Data).toBe("QUJD");
  });
});

describe("pricing", () => {
  it("prices Opus 5.5 at $4 in, $20 out, $0.20 cache read and $5 cache write per million", () => {
    const cost = costUsd("claude-opus-5-5", { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 10_000 });
    expect(cost).toBeCloseTo(4 + 2 + 0.4 + 0.05, 10);
  });

  it("prices Haiku 5.5 by prompt length: over 100,000 prompt tokens pays the higher prices", () => {
    expect(costUsd("claude-haiku-5-5", { input: 50_000, output: 1_000, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(0.005 + 0.0005, 10);
    expect(costUsd("claude-haiku-5-5", { input: 20_000, output: 1_000, cacheRead: 90_000, cacheWrite: 0 })).toBeCloseTo(0.01 + 0.0025 + 0.0045, 10);
  });

  it("matches a dated snapshot id and gives no price for an unknown model", () => {
    expect(costUsd("claude-haiku-4-5-20251001", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(1, 10);
    expect(costUsd("claude-opus-5-6", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
    expect(costUsd("gpt-9", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });
});

function pending(i: number, payload: PendingSpan["payload"] = null): PendingSpan {
  return {
    span: {
      spanId: `s${i}`,
      traceId: "t",
      userId: null,
      parentSpanId: null,
      kind: "engine",
      layer: "tools",
      name: `cmd ${i}`,
      agent: "lead",
      phase: "answer",
      status: "ok",
      error: null,
      startedAt: i,
      durationMs: 30,
      selfMs: 30,
      model: null,
      providerId: null,
      tokens: null,
      costUsd: null,
      site: null,
      ref: null,
      attrs: {},
      hasPayload: payload !== null,
    },
    payload,
  };
}

function recorderHarness(opts: { failures?: number; maxSpans?: number; maxPayloadBytes?: number } = {}) {
  const writes: WriteTelemetryInput[] = [];
  let failuresLeft = opts.failures ?? 0;
  const metrics = new MetricBuffer();
  const recorder = new Recorder({
    write: async (batch) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("database down");
      }
      writes.push(structuredClone(batch));
    },
    metrics,
    maxSpans: opts.maxSpans,
    maxPayloadBytes: opts.maxPayloadBytes,
  });
  return {
    recorder,
    writes,
    stored: () => writes.flatMap((w) => w.spans.map((s) => s.spanId)),
    storedMetric: (name: string) => writes.flatMap((w) => w.metrics).filter((m) => m.name === name).reduce((n, m) => n + m.value, 0),
    setFailures: (n: number) => {
      failuresLeft = n;
    },
  };
}

describe("recorder", () => {
  it("writes in batches of at most 200 spans", async () => {
    const h = recorderHarness();
    for (let i = 0; i < 450; i++) h.recorder.push(pending(i));
    await h.recorder.flush();
    expect(h.writes.map((w) => w.spans.length)).toEqual([200, 200, 50]);
    expect(h.stored()).toHaveLength(450);
  });

  it("writes on its own within the flush interval", async () => {
    vi.useFakeTimers();
    try {
      const h = recorderHarness();
      h.recorder.push(pending(1));
      expect(h.writes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(600);
      expect(h.stored()).toEqual(["s1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the oldest spans over the cap and counts them", async () => {
    const h = recorderHarness({ maxSpans: 5 });
    for (let i = 0; i < 8; i++) h.recorder.push(pending(i));
    await h.recorder.flush();
    expect(h.stored()).toEqual(["s3", "s4", "s5", "s6", "s7"]);
    expect(h.recorder.dropped).toBe(3);
    expect(h.storedMetric("monitor.dropped_spans")).toBe(3);
  });

  it("drops payloads before spans when payloads pass their cap", async () => {
    const h = recorderHarness({ maxPayloadBytes: 1_000 });
    for (let i = 0; i < 3; i++) h.recorder.push(pending(i, { input: "x".repeat(600), output: null, approxBytes: 600 }));
    await h.recorder.flush();
    expect(h.stored()).toEqual(["s0", "s1", "s2"]);
    const payloadIds = h.writes.flatMap((w) => w.payloads.map((p) => p.spanId));
    expect(payloadIds).toEqual(["s2"]);
    const spans = h.writes.flatMap((w) => w.spans);
    expect(spans.map((s) => s.hasPayload)).toEqual([false, false, true]);
  });

  it("tries a failed batch once more, then drops and counts it, and never throws to the caller", async () => {
    const h = recorderHarness({ failures: 1 });
    h.recorder.push(pending(1));
    await h.recorder.flush();
    expect(h.stored()).toEqual(["s1"]);

    h.setFailures(2);
    h.recorder.push(pending(2));
    await expect(h.recorder.flush()).resolves.toBeUndefined();
    expect(h.stored()).toEqual(["s1"]);
    expect(h.recorder.dropped).toBe(1);

    h.recorder.push(pending(3));
    await h.recorder.flush();
    expect(h.stored()).toEqual(["s1", "s3"]);
    expect(h.storedMetric("monitor.dropped_spans")).toBe(1);
  });

  it("cuts each side of a payload at 256 KB with a note of its real size", async () => {
    const h = recorderHarness();
    const big = "y".repeat(PAYLOAD_CAP_BYTES + 5_000);
    h.recorder.push(pending(1, { input: big, output: { ok: true }, approxBytes: big.length }));
    await h.recorder.flush();
    const [p] = h.writes[0].payloads;
    expect(p.inputBytes).toBe(PAYLOAD_CAP_BYTES + 5_002);
    expect(p.input).toMatchObject({ truncated: true, bytes: PAYLOAD_CAP_BYTES + 5_002 });
    expect(JSON.stringify(p.input).length).toBeLessThan(PAYLOAD_CAP_BYTES + 200);
    expect(p.output).toEqual({ ok: true });
  });

  it("stores a shared system prompt once and points each payload at it", async () => {
    const h = recorderHarness();
    const system = [{ text: "You are the lead agent.", cache: true }];
    h.recorder.push(pending(1, { input: { messages: ["a"] }, output: null, approxBytes: 10, shared: { system } }));
    h.recorder.push(pending(2, { input: { messages: ["b"] }, output: null, approxBytes: 10, shared: { system } }));
    await h.recorder.flush();
    const payloads = h.writes.flatMap((w) => w.payloads);
    const blobs = payloads.filter((p) => p.spanId.startsWith("sha256:"));
    expect(blobs).toHaveLength(1);
    expect(blobs[0].input).toEqual(system);
    const s1 = payloads.find((p) => p.spanId === "s1")!;
    expect(s1.input).toEqual({ messages: ["a"], system: { blob: blobs[0].spanId } });
  });

  it("flushes what is queued when stopped", async () => {
    const h = recorderHarness();
    h.recorder.push(pending(1));
    await h.recorder.stop();
    expect(h.stored()).toEqual(["s1"]);
  });
});
