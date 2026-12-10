import { describe, expect, it } from "vitest";
import type { LoadingSign, ProgressSnapshot, SettleRecord, SettleResult } from "../src/model/types";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import { LOADING_SIGNS_PROBE, SETTLE_GLOBAL, buildSettleScript } from "../src/adapters/engine/probes";
import { DEFAULT_WAIT_LIMIT_MS, MAX_WAIT_MS, POLL_MS, SETTLE_OPTIONS, STALL_MS, waitAfterStep, waitSummary } from "../src/runner/primitives/waitAfterStep";
import { FakeEngine } from "./fakes/engine";

const SPINNER: LoadingSign = { kind: "spinner", detail: "div.seat-map-spinner" };

function settleResult(started: Partial<SettleResult["started"]> = {}, mutations = 0): SettleResult {
  return { quietMs: 80, tookMs: 90, started: { urlChanged: false, requests: 0, loading: false, ...started }, mutations };
}

/** A fake clock: sleep moves time on; probes take no time. */
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const quietDeps = (() => {
  const c = clock();
  return { settle: async () => settleResult(), loadingSigns: async () => [], now: c.now, sleep: c.sleep };
})();

/** A click starts a request; a spinner shows until `at` ms, then the seat grid (done signal) appears. */
function depsWhereSpinnerClearsAt(at: number) {
  const c = clock();
  let settles = 0;
  return {
    settle: async () => settleResult(settles++ === 0 ? { requests: 2 } : {}),
    loadingSigns: async () => (c.now() < at ? [SPINNER] : []),
    doneSignal: async () => c.now() >= at,
    now: c.now,
    sleep: c.sleep,
  };
}

const foreverSpinnerDeps = (() => {
  const c = clock();
  return {
    settle: async () => settleResult({ requests: 1, loading: true }),
    loadingSigns: async () => [SPINNER],
    now: c.now,
    sleep: c.sleep,
  };
})();

function freshForeverSpinner() {
  const c = clock();
  return {
    settle: async () => settleResult({ requests: 1 }),
    loadingSigns: async () => [SPINNER],
    now: c.now,
    sleep: c.sleep,
  };
}

describe("waitAfterStep", () => {
  it("returns at once when nothing started", async () => {
    const r = await waitAfterStep(quietDeps);
    expect(r.endedBy).toBe("nothing_started");
    expect(r.ms).toBe(0);
    expect(r.stillLoading).toEqual([]);
  });

  it("waits for the done signal and no loading sign", async () => {
    const r = await waitAfterStep(depsWhereSpinnerClearsAt(5000));
    expect(r.endedBy).toBe("done_signal");
    expect(r.ms).toBeGreaterThanOrEqual(5000);
    expect(r.ms).toBeLessThan(5000 + POLL_MS + 1);
    expect(r.stillLoading).toEqual([]);
  });

  it("never-ending spinner stops at the limit", async () => {
    const r = await waitAfterStep(foreverSpinnerDeps, 15_000);
    expect(r.endedBy).toBe("limit");
    expect(r.ms).toBe(15_000);
    expect(r.stillLoading[0].kind).toBe("spinner");
  });

  it("uses 15 s when no pattern gives a limit", async () => {
    const r = await waitAfterStep(freshForeverSpinner());
    expect(DEFAULT_WAIT_LIMIT_MS).toBe(15_000);
    expect(r.limitMs).toBe(15_000);
    expect(r.ms).toBe(15_000);
  });

  it("honours a pattern's shorter limit", async () => {
    const r = await waitAfterStep(freshForeverSpinner(), 4000);
    expect(r).toMatchObject({ endedBy: "limit", limitMs: 4000, ms: 4000 });
  });

  it("a step that went to a new address and settled with no loading sign ends quiet", async () => {
    const c = clock();
    const r = await waitAfterStep({
      settle: async () => {
        c.advance(300);
        return settleResult({ urlChanged: true, requests: 5 }, 120);
      },
      loadingSigns: async () => [],
      now: c.now,
      sleep: c.sleep,
    });
    expect(r).toMatchObject({ endedBy: "quiet", ms: 300, stillLoading: [] });
  });

  it("without a done signal, waits until the page stops loading and no sign is left", async () => {
    const c = clock();
    let settles = 0;
    const r = await waitAfterStep({
      // The document is still loading for the first three settles.
      settle: async () => settleResult({ urlChanged: settles === 0, loading: settles++ < 3 }),
      loadingSigns: async () => (c.now() < 1000 ? [{ kind: "skeleton", detail: "div.card-skeleton" }] : []),
      now: c.now,
      sleep: c.sleep,
    });
    expect(r.endedBy).toBe("quiet");
    expect(r.ms).toBeGreaterThanOrEqual(1000);
    expect(settles).toBeGreaterThanOrEqual(4);
  });

  it("a loading sign alone counts as started", async () => {
    const c = clock();
    const r = await waitAfterStep({
      settle: async () => settleResult(),
      loadingSigns: async () => (c.now() < 500 ? [SPINNER] : []),
      now: c.now,
      sleep: c.sleep,
    });
    expect(r.endedBy).toBe("quiet");
    expect(r.ms).toBe(500);
  });

  it("a done signal that is already there still waits for the loading signs to go", async () => {
    const c = clock();
    const r = await waitAfterStep({
      settle: async () => settleResult({ requests: 1 }),
      loadingSigns: async () => (c.now() < 750 ? [SPINNER] : []),
      doneSignal: async () => true,
      now: c.now,
      sleep: c.sleep,
    });
    expect(r).toMatchObject({ endedBy: "done_signal", ms: 750 });
  });

  it("a settle that throws (the page went away mid-step) waits one poll; it never fails the step", async () => {
    const c = clock();
    const r = await waitAfterStep({
      settle: async () => {
        throw new Error("eval failed");
      },
      loadingSigns: async () => {
        throw new Error("eval failed");
      },
      now: c.now,
      sleep: c.sleep,
    });
    expect(r).toMatchObject({ endedBy: "quiet", ms: POLL_MS, stillLoading: [] });
  });
});

/**
 * A page on a fake clock that loads until `readyAt`: a request starts, a spinner shows, and
 * while `moving` the visible text grows every second; from `readyAt` on, the results are there.
 */
function loadingPage(readyAt: number, opts: { moving: boolean; doneSignal?: boolean }) {
  const c = clock();
  let settles = 0;
  const text = () => {
    if (c.now() >= readyAt) return "25 flights found";
    return opts.moving ? `Searching ${Math.floor(c.now() / 1000)}` : "Searching";
  };
  return {
    settle: async () => settleResult({ urlChanged: settles++ === 0, requests: 1, loading: c.now() < readyAt }),
    loadingSigns: async () => (c.now() < readyAt ? [SPINNER] : []),
    progress: async (): Promise<ProgressSnapshot> => ({
      url: "https://flights.example/results",
      signs: c.now() < readyAt ? [SPINNER] : [],
      inflight: c.now() < readyAt ? 1 : 0,
      textLength: text().length,
      textHash: text(),
    }),
    ...(opts.doneSignal ? { doneSignal: async () => text().includes("flights found") } : {}),
    now: c.now,
    sleep: c.sleep,
  };
}

describe("waitAfterStep on a page that keeps loading", () => {
  it("waits past the limit while the page makes progress, and succeeds when it loads at 22 s", async () => {
    const r = await waitAfterStep(loadingPage(22_000, { moving: true }));
    expect(r.endedBy).toBe("quiet");
    expect(r.ms).toBeGreaterThanOrEqual(22_000);
    expect(r.ms).toBeLessThan(22_000 + POLL_MS + 1);
    expect(r.extendedMs).toBe(r.ms - DEFAULT_WAIT_LIMIT_MS);
    expect(r.stillLoading).toEqual([]);
  });

  it("stops at about 20 s as stalled when a spinner shows and nothing changes", async () => {
    const r = await waitAfterStep(loadingPage(Number.POSITIVE_INFINITY, { moving: false }));
    expect(r.endedBy).toBe("stalled");
    expect(r.ms).toBeGreaterThanOrEqual(STALL_MS);
    expect(r.ms).toBeLessThanOrEqual(STALL_MS + 1_000);
    expect(r.stillLoading).toEqual([SPINNER]);
  });

  it("returns at once on a page that is ready in 300 ms", async () => {
    const r = await waitAfterStep(loadingPage(300, { moving: true }));
    expect(r.endedBy).toBe("quiet");
    expect(r.ms).toBeLessThan(1_000);
    expect(r.extendedMs).toBe(0);
  });

  it("stops at the 60 s cap on a page that changes forever", async () => {
    const r = await waitAfterStep(loadingPage(Number.POSITIVE_INFINITY, { moving: true }));
    expect(r.endedBy).toBe("limit");
    expect(r.ms).toBe(MAX_WAIT_MS);
  });

  it("replays the 17:52 Trip.com case: results at 18 s are waited for, not cut off at 15 s", async () => {
    // Before: the wait ended at 15 s by its limit with five loading signs, and the lead
    // reported that results never loaded.
    const r = await waitAfterStep(loadingPage(18_000, { moving: true, doneSignal: true }));
    expect(r.endedBy).toBe("done_signal");
    expect(r.ms).toBeGreaterThanOrEqual(18_000);
    expect(r.ms).toBeLessThan(18_000 + POLL_MS + 1);
    expect(r.stillLoading).toEqual([]);
  });

  it("without a progress probe still stops at the limit", async () => {
    const { progress: _unused, ...deps } = loadingPage(22_000, { moving: true });
    expect(await waitAfterStep(deps)).toMatchObject({ endedBy: "limit", ms: DEFAULT_WAIT_LIMIT_MS, extendedMs: 0 });
  });
});

describe("waitSummary", () => {
  it("adds up the waits and keeps the most telling end", () => {
    const rec = (endedBy: SettleRecord["endedBy"], ms: number, extendedMs = 0): SettleRecord => ({ ms, endedBy, limitMs: 15_000, extendedMs, stillLoading: [] });
    expect(waitSummary([rec("quiet", 900), rec("stalled", 20_000, 5_000), rec("done_signal", 2_000)])).toEqual({
      waitedMs: 22_900,
      extendedMs: 5_000,
      endedBy: "stalled",
    });
    expect(waitSummary([])).toEqual({ waitedMs: 0, extendedMs: 0, endedBy: null });
  });
});

describe("AgentBrowserEngine settle and loading signs (scripted CLI)", () => {
  function engineAnswering(stdout: string, code = 0) {
    const sent: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "",
      profileDir: "unused",
      session: `settle-unit-${Date.now()}`,
      exec: async (args) => {
        sent.push(args);
        return { code, stdout, stderr: code ? "Execution context was destroyed" : "" };
      },
    });
    return { engine, sent };
  }

  it("sends one eval of the settle script with the asked limits and parses its answer", async () => {
    const answer = { quietMs: 84, tookMs: 811, started: { urlChanged: true, requests: 5, loading: false }, mutations: 503 };
    const { engine, sent } = engineAnswering(JSON.stringify(JSON.stringify(answer)));
    expect(await engine.settle(SETTLE_OPTIONS)).toEqual(answer);
    expect(sent).toHaveLength(1);
    const evalAt = sent[0].indexOf("eval");
    expect(sent[0].slice(evalAt, evalAt + 2)).toEqual(["eval", "-b"]);
    const script = Buffer.from(sent[0][evalAt + 2], "base64").toString("utf8");
    expect(script).toContain('{"quietMs":80,"maxMs":800,"loadingMaxMs":3000}');
    expect(script).toContain(SETTLE_GLOBAL);
  });

  it("throws when the page went away mid-settle", async () => {
    const { engine } = engineAnswering("", 1);
    await expect(engine.settle(SETTLE_OPTIONS)).rejects.toThrow(/settle failed: eval-failed/);
  });

  it("parses loading signs and refuses an unknown kind", async () => {
    const signs = [{ kind: "spinner", detail: "div.showtimes-placeholder__container" }];
    expect(await engineAnswering(JSON.stringify(JSON.stringify(signs))).engine.loadingSigns()).toEqual(signs);
    const bad = JSON.stringify(JSON.stringify([{ kind: "throbber", detail: "x" }]));
    await expect(engineAnswering(bad).engine.loadingSigns()).rejects.toThrow(/schema/);
  });

  it("both in-page scripts are valid JavaScript", () => {
    expect(() => new Function(`return ${buildSettleScript(SETTLE_OPTIONS)}`)).not.toThrow();
    expect(() => new Function(`return ${LOADING_SIGNS_PROBE}`)).not.toThrow();
  });
});

describe("FakeEngine settle and loading signs", () => {
  it("returns scripted settle results in order, then a quiet one", async () => {
    const engine = new FakeEngine({ settleResults: [settleResult({ urlChanged: true })] });
    expect((await engine.settle({ quietMs: 80, maxMs: 800, loadingMaxMs: 3000 })).started.urlChanged).toBe(true);
    expect((await engine.settle({ quietMs: 80, maxMs: 800, loadingMaxMs: 3000 })).started).toEqual({
      urlChanged: false,
      requests: 0,
      loading: false,
    });
  });

  it("reads loading signs from the current page", async () => {
    const engine = new FakeEngine({ initialUrl: "https://x.test/seats", pages: { "/seats": { elements: [], loadingSigns: [SPINNER] } } });
    expect(await engine.loadingSigns()).toEqual([SPINNER]);
  });
});
