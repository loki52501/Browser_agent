import { describe, expect, it } from "vitest";
import { runScript } from "../src/runner/script/sandbox";
import {
  DEFAULT_SCRIPT_LIMITS,
  type HostPrimitive,
  type PrimitiveReply,
  type ScriptHost,
  type ScriptLimits,
} from "../src/runner/script/types";

interface HostLog {
  calls: Array<{ name: HostPrimitive; args: Record<string, unknown> }>;
  maxInFlight: number;
}

/** A host that answers every primitive after `delayMs`, unless `answer` says otherwise. */
function fakeHost(
  opts: { delayMs?: number; answer?: (name: HostPrimitive, args: Record<string, unknown>, n: number) => PrimitiveReply | null } = {}
): ScriptHost & { log: HostLog } {
  const log: HostLog = { calls: [], maxInFlight: 0 };
  let inFlight = 0;
  return {
    log,
    async call(name, args) {
      log.calls.push({ name, args });
      const n = log.calls.length;
      inFlight += 1;
      log.maxInFlight = Math.max(log.maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 0));
      inFlight -= 1;
      return (
        opts.answer?.(name, args, n) ?? {
          kind: "ok",
          toolCallId: `child-${n}`,
          text: `${name} result ${n}`,
          isError: false,
          data: null,
        }
      );
    },
  };
}

const limits = (over: Partial<ScriptLimits>): ScriptLimits => ({ ...DEFAULT_SCRIPT_LIMITS, ...over });

describe("run_script sandbox", () => {
  it("runs the primitives through the host and returns the script's value", async () => {
    const host = fakeHost();
    const res = await runScript(
      `const s = await search(["weather paris"]);
       await open("https://weather.example/paris");
       const page = await observe();
       return { from: s.toolCallId, page: page.text };`,
      host,
      { searched: false }
    );
    expect(res.outcome).toEqual({ status: "ok", valueText: JSON.stringify({ from: "child-1", page: "observe result 3" }) });
    expect(host.log.calls.map((c) => c.name)).toEqual(["search", "open", "observe"]);
    expect(host.log.calls[1].args).toEqual({ url: "https://weather.example/paris" });
    expect(res.calls.map((c) => c.toolName)).toEqual(["web_search", "act", "observe"]);
    expect(res.primitiveCount).toBe(3);
  });

  it("refuses browser primitives until the task has searched", async () => {
    const host = fakeHost();
    const res = await runScript(`await observe(); return 1;`, host, { searched: false });
    expect(res.outcome.status).toBe("error");
    expect((res.outcome as { message: string }).message).toContain("observe() needs a web search first");
    expect(host.log.calls).toHaveLength(0);

    const after = await runScript(`await observe(); return 1;`, fakeHost(), { searched: true });
    expect(after.outcome).toEqual({ status: "ok", valueText: "1" });
  });

  it("has no process, require, fetch, timers or host objects", async () => {
    const res = await runScript(
      `return ["process", "require", "fetch", "setTimeout", "setInterval", "module", "Buffer", "global", "XMLHttpRequest"]
         .filter((n) => typeof globalThis[n] !== "undefined");`,
      fakeHost(),
      { searched: true }
    );
    expect(res.outcome).toEqual({ status: "ok", valueText: "[]" });

    const escape = await runScript(
      `return (function () { return this.constructor.constructor("return typeof process")(); })();`,
      fakeHost(),
      { searched: true }
    );
    expect(escape.outcome).toEqual({ status: "ok", valueText: JSON.stringify("undefined") });
  });

  it("stops at the first stop reply and runs nothing after it", async () => {
    const step = { action: "click" as const, role: "button", name: "Pay now" };
    const host = fakeHost({
      answer: (name, _args, n) =>
        name === "act" ? { kind: "stop", stop: { status: "paused_for_approval", toolCallId: `child-${n}`, step, reason: "payment" } } : null,
    });
    const res = await runScript(
      `await search(["x"]); await act([{action:"click", role:"button", name:"Pay now"}]); await observe(); return "never";`,
      host,
      { searched: false }
    );
    expect(res.outcome).toEqual({ status: "paused_for_approval", toolCallId: "child-2", step, reason: "payment" });
    expect(host.log.calls.map((c) => c.name)).toEqual(["search", "act"]);
    expect(res.calls.map((c) => c.toolName)).toEqual(["web_search"]);
  });

  it("stops at the time limit, letting the running primitive finish", async () => {
    const host = fakeHost({ delayMs: 150 });
    const started = Date.now();
    const res = await runScript(`while (true) { await observe(); }`, host, {
      searched: true,
      limits: limits({ wallMs: 400 }),
    });
    expect(res.outcome.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_500);
    // Every call the host started also finished and is in the record.
    expect(res.calls).toHaveLength(host.log.calls.length);
  });

  it("waitFor on a loading page pauses the wall clock and counts as one call", async () => {
    // The page loads for 500 ms; the script's limit is 300 ms.
    const host = fakeHost({
      delayMs: 500,
      answer: (name, _args, n) =>
        name === "waitFor"
          ? {
              kind: "ok",
              toolCallId: `child-${n}`,
              text: "ready",
              isError: false,
              data: { ready: true, waitedMs: 500, pausedMs: 500, stillLoading: [], progressed: true },
            }
          : null,
    });
    const res = await runScript(`const w = await waitFor({ text: "25 flights found", upToMs: 30000 }); return w.data.ready;`, host, {
      searched: true,
      limits: limits({ wallMs: 300 }),
    });
    expect(res.outcome).toEqual({ status: "ok", valueText: "true" });
    expect(host.log.calls).toEqual([{ name: "waitFor", args: { opts: { text: "25 flights found", upToMs: 30000 } } }]);
    expect(res.calls.map((c) => c.toolName)).toEqual(["wait_for"]);
    expect(res.primitiveCount).toBe(1);
    expect(res.primitives).toEqual({ waitFor: 1 });
  });

  it("waitFor on a page that is not loading still counts against the wall clock", async () => {
    const host = fakeHost({
      delayMs: 200,
      answer: (name, _args, n) =>
        name === "waitFor"
          ? { kind: "ok", toolCallId: `child-${n}`, text: "not ready", isError: false, data: { ready: false, waitedMs: 200, pausedMs: 0, stillLoading: [], progressed: false } }
          : null,
    });
    const res = await runScript(`while (true) { await waitFor({ text: "x" }); }`, host, { searched: true, limits: limits({ wallMs: 500 }) });
    expect(res.outcome.status).toBe("timeout");
  });

  it("waitFor may run inside parallel()", async () => {
    const res = await runScript(`return (await parallel(() => waitFor({ gone: "Loading" }), () => observe())).length;`, fakeHost(), {
      searched: true,
    });
    expect(res.outcome).toEqual({ status: "ok", valueText: "2" });
  });

  it("stops a busy loop at the time limit", async () => {
    const res = await runScript(`while (true) {}`, fakeHost(), { searched: true, limits: limits({ wallMs: 300 }) });
    expect(res.outcome.status).toBe("timeout");
  });

  it("stops after the call cap", async () => {
    const host = fakeHost();
    const res = await runScript(`for (;;) { try { await observe(); } catch {} }`, host, {
      searched: true,
      limits: limits({ maxCalls: 5 }),
    });
    expect(res.outcome.status).toBe("call_cap");
    expect(host.log.calls).toHaveLength(5);
    expect(res.primitiveCount).toBe(6);
  });

  it("stops at the memory limit", async () => {
    const res = await runScript(
      `const keep = []; for (;;) keep.push(new Array(100000).fill(1));`,
      fakeHost(),
      { searched: true, limits: limits({ memoryBytes: 16 * 1024 * 1024 }) }
    );
    expect(res.outcome.status).toBe("memory");
  }, 30_000);

  it("cuts a long result with a note", async () => {
    const res = await runScript(`return "y".repeat(20000);`, fakeHost(), { searched: true });
    expect(res.outcome.status).toBe("ok");
    const text = (res.outcome as { valueText: string }).valueText;
    expect(text.length).toBeLessThan(8_200);
    expect(text).toContain("[truncated: the returned value was 20002 characters");
  });

  it("parallel() keeps at most 4 read-only thunks in flight", async () => {
    const host = fakeHost({ delayMs: 60 });
    const res = await runScript(
      `const r = await parallel(...[1,2,3,4,5,6,7].map((i) => () => search(["q" + i])));
       return r.map((x) => x.text);`,
      host,
      { searched: false }
    );
    expect(res.outcome.status).toBe("ok");
    expect(JSON.parse((res.outcome as { valueText: string }).valueText)).toHaveLength(7);
    expect(host.log.calls).toHaveLength(7);
    expect(host.log.maxInFlight).toBe(4);
  });

  it("parallel() refuses act, open, seek and note", async () => {
    for (const call of [`act([{action:"scroll", direction:"down"}])`, `open("https://a.example")`, `seek("x")`, `note("a", "b")`]) {
      const host = fakeHost();
      const res = await runScript(`return await parallel(() => observe(), () => ${call});`, host, { searched: true });
      expect(res.outcome.status).toBe("error");
      expect((res.outcome as { message: string }).message).toContain("cannot run while parallel() is running");
      expect(host.log.calls.map((c) => c.name)).toEqual(["observe"]);
    }
  });

  it("a stop inside parallel() ends the script once the other running calls finish", async () => {
    const host = fakeHost({
      delayMs: 50,
      answer: (_name, _args, n) =>
        n === 1 ? { kind: "stop", stop: { status: "needs_handoff", toolCallId: "child-1", reason: "CAPTCHA" } } : null,
    });
    const res = await runScript(
      `await parallel(() => observe(), () => observe(), () => observe(), () => observe(), () => observe(), () => observe());
       return "never";`,
      host,
      { searched: true }
    );
    expect(res.outcome).toEqual({ status: "needs_handoff", toolCallId: "child-1", reason: "CAPTCHA" });
    // The first four started together; none started after the stop.
    expect(host.log.calls).toHaveLength(4);
    expect(res.calls).toHaveLength(3);
  });

  it("sleep() waits at most the sleep cap", async () => {
    const started = Date.now();
    const res = await runScript(`await sleep(60000); return "woke";`, fakeHost(), {
      searched: true,
      limits: limits({ maxSleepMs: 100 }),
    });
    expect(res.outcome).toEqual({ status: "ok", valueText: JSON.stringify("woke") });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reports a thrown error", async () => {
    const res = await runScript(`throw new Error("no luck");`, fakeHost(), { searched: true });
    expect(res.outcome).toEqual({ status: "error", message: "Error: no luck" });
  });
});
