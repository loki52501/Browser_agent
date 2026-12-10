import { describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import { buildProgressProbe } from "../src/adapters/engine/probes";
import type { LoadingSign, ProgressSnapshot } from "../src/model/types";
import {
  HELPER_LAST_TURN_MS,
  HELPER_LEASE_MS,
  WAIT_FOR_MAX_MS,
  formatWaitFor,
  helperClock,
  loadingLine,
  parseWaitForArgs,
  progressed,
  waitForPage,
} from "../src/runner/primitives/progress";

const SPINNER: LoadingSign = { kind: "spinner", detail: "div.progress-loading" };
const SKELETON: LoadingSign = { kind: "skeleton", detail: "div.list-placeholder-v2" };

const snap = (over: Partial<ProgressSnapshot> = {}): ProgressSnapshot => ({
  url: "https://flights.example/results",
  signs: [],
  inflight: 0,
  textLength: 100,
  textHash: "abc",
  ...over,
});

describe("progressed", () => {
  it("is true when the address, the loading signs or the visible text changed", () => {
    expect(progressed(snap(), snap())).toBe(false);
    expect(progressed(snap(), snap({ url: "https://flights.example/results?page=2" }))).toBe(true);
    expect(progressed(snap({ signs: [SPINNER] }), snap({ signs: [SPINNER, SKELETON] }))).toBe(true);
    expect(progressed(snap(), snap({ textLength: 140 }))).toBe(true);
    expect(progressed(snap(), snap({ textHash: "abd" }))).toBe(true);
  });

  it("ignores the order of the signs and the open request count", () => {
    expect(progressed(snap({ signs: [SPINNER, SKELETON] }), snap({ signs: [SKELETON, SPINNER] }))).toBe(false);
    expect(progressed(snap({ inflight: 3 }), snap({ inflight: 0 }))).toBe(false);
  });
});

describe("loadingLine", () => {
  it("names the signs while the page loads, and is null when it does not", () => {
    expect(loadingLine([SPINNER, SKELETON])).toBe("Page still loading: div.progress-loading, div.list-placeholder-v2");
    expect(loadingLine([])).toBeNull();
  });
});

describe("parseWaitForArgs", () => {
  it("needs text or gone, and caps upToMs at 30 s", () => {
    expect(parseWaitForArgs({})).toMatch(/needs text/);
    expect(parseWaitForArgs({ text: "  " })).toMatch(/needs text/);
    expect(parseWaitForArgs({ text: "flights found", upToMs: 90_000 })).toEqual({ text: "flights found", upToMs: WAIT_FOR_MAX_MS });
    expect(parseWaitForArgs({ gone: "Loading" })).toEqual({ gone: "Loading", upToMs: WAIT_FOR_MAX_MS });
    expect(parseWaitForArgs({ text: "a", gone: "b", upToMs: 2_000 })).toEqual({ text: "a", gone: "b", upToMs: 2_000 });
  });
});

/** A fake clock and a page whose look depends on the time. */
function timeline(at: (t: number) => { signs?: LoadingSign[]; text: string; inflight?: number }) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    progress: async (find: string[]): Promise<ProgressSnapshot> => {
      const p = at(t);
      return snap({
        signs: p.signs ?? [],
        inflight: p.inflight ?? 0,
        textLength: p.text.length,
        textHash: p.text,
        found: find.map((f) => p.text.toLowerCase().includes(f.toLowerCase())),
      });
    },
  };
}

describe("waitForPage", () => {
  it("resolves when the text shows, and counts the loading time as paused", async () => {
    const deps = timeline((t) => (t < 4_000 ? { signs: [SPINNER], text: `Loading ${t}` } : { text: "25 flights found" }));
    const res = await waitForPage(deps, { text: "flights found", upToMs: 30_000 });
    expect(res).toMatchObject({ ready: true, waitedMs: 4_000, pausedMs: 4_000, stillLoading: [], progressed: true });
  });

  it("resolves when the text is gone", async () => {
    const deps = timeline((t) => (t < 1_500 ? { text: "Loading..." } : { text: "Results" }));
    expect(await waitForPage(deps, { gone: "loading", upToMs: 30_000 })).toMatchObject({ ready: true, waitedMs: 1_500 });
  });

  it("reports what is still loading and whether the page moved when the time is up", async () => {
    const moving = await waitForPage(
      timeline((t) => ({ signs: [SPINNER], text: `91 percent loading ${Math.floor(t / 1000)}` })),
      { text: "flights found", upToMs: 3_000 }
    );
    expect(moving).toMatchObject({ ready: false, waitedMs: 3_000, stillLoading: ["div.progress-loading"], progressed: true });
    expect(formatWaitFor({ text: "flights found" }, moving)).toBe(
      'not ready: waited 3.0 s for "flights found" to show. Page still loading: div.progress-loading. The page is still changing: wait again.'
    );

    const stuck = await waitForPage(timeline(() => ({ signs: [SPINNER], text: "91 percent loading" })), { text: "flights found", upToMs: 3_000 });
    expect(stuck).toMatchObject({ ready: false, progressed: false, stillLoading: ["div.progress-loading"] });
  });

  it("does not pause the clock on a page that is not loading", async () => {
    const res = await waitForPage(timeline(() => ({ text: "No flights" })), { text: "flights found", upToMs: 2_000 });
    expect(res).toMatchObject({ ready: false, waitedMs: 2_000, pausedMs: 0 });
  });
});

describe("helperClock", () => {
  const t = { startedAt: 0, renewedAt: 0, ceilingMs: 600_000 };
  it("goes on while the lease holds, with the last turn under 25 s of lease left", () => {
    expect(helperClock(10_000, t)).toEqual({ stop: null, lastTurn: false });
    expect(helperClock(HELPER_LEASE_MS - HELPER_LAST_TURN_MS + 1, t)).toEqual({ stop: null, lastTurn: true });
  });

  it("stops as stalled when the lease runs out, and at the ceiling even with progress", () => {
    expect(helperClock(HELPER_LEASE_MS, t).stop).toBe("stalled");
    expect(helperClock(HELPER_LEASE_MS + 5_000, { ...t, renewedAt: 10_000 }).stop).toBeNull();
    expect(helperClock(600_000, { ...t, renewedAt: 599_000 }).stop).toBe("ceiling");
    expect(helperClock(590_000, { ...t, renewedAt: 589_000 }).lastTurn).toBe(true);
  });
});

describe("the progress probe", () => {
  it("is valid JavaScript", () => {
    expect(() => new Function(`return ${buildProgressProbe(["flights found", "Loading"])}`)).not.toThrow();
  });

  it("parses what the page returns, and throws on a bad answer", async () => {
    const out = { url: "https://x.test/p", signs: [SPINNER], inflight: 2, textLength: 10, textHash: "9f", found: [true] };
    const make = (stdout: string) =>
      new AgentBrowserEngine({
        allowedOrigin: "*",
        chromePath: "",
        profileDir: "/tmp/p",
        session: "t",
        exec: async () => ({ code: 0, stdout, stderr: "" }),
      });
    expect(await make(JSON.stringify(JSON.stringify(out))).progress(["x"])).toEqual(out);
    await expect(make('"{}"').progress()).rejects.toThrow(/progress failed/);
  });
});
