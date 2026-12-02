import { describe, expect, it, vi } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import { SAVED_CARD_PATTERN } from "../src/adapters/engine/probes";
import type { Step } from "../src/model/types";

const FACTS = {
  kind: "link",
  href: "/showtimes",
  formMethod: null,
  region: "main",
  matchedName: true,
  containerText: "BUY TICKETS",
};
const STEP: Step = { action: "click", role: "link", name: "BUY TICKETS" };

function make(opts: { snapshot?: string; box?: string; evalOut?: string; evalCode?: number } = {}) {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    const has = (w: string) => args.includes(w);
    if (has("snapshot")) return { code: 0, stdout: opts.snapshot ?? '- link "BUY TICKETS" [ref=e2]', stderr: "" };
    if (has("box")) return { code: 0, stdout: opts.box ?? "x: 8\ny: 26\nwidth: 100\nheight: 18", stderr: "" };
    if (has("eval")) return { code: opts.evalCode ?? 0, stdout: opts.evalOut ?? "", stderr: "" };
    if (has("url")) return { code: 0, stdout: "https://x.test/p", stderr: "" };
    if (has("batch")) return { code: 0, stdout: "[]", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const engine = new AgentBrowserEngine({
    allowedOrigin: "*",
    chromePath: "",
    profileDir: "C:\\p",
    session: "t",
    exec,
  });
  return { engine, calls };
}

const BOX = "x: 8\ny: 26\nwidth: 100\nheight: 18";
const encoded = (v: unknown) => JSON.stringify(JSON.stringify(v));

describe("describeTarget", () => {
  it("resolves the ref, boxes it and parses the probe", async () => {
    const { engine, calls } = make({ evalOut: encoded(FACTS) });
    expect(await engine.describeTarget(STEP)).toEqual(FACTS);
    expect(calls.some((c) => c.includes("box") && c.includes("@e2"))).toBe(true);
  });

  it("returns null when the step cannot be resolved", async () => {
    const { engine } = make({ snapshot: '- button "Other" [ref=e1]', evalOut: encoded(FACTS) });
    expect(await engine.describeTarget(STEP)).toBeNull();
  });

  it("returns null when the probe output is not valid or eval fails", async () => {
    expect(await make({ evalOut: "not json" }).engine.describeTarget(STEP)).toBeNull();
    expect(await make({ evalOut: encoded({ kind: "bogus" }) }).engine.describeTarget(STEP)).toBeNull();
    expect(await make({ evalOut: "", evalCode: 1 }).engine.describeTarget(STEP)).toBeNull();
    expect(await make({ box: "garbage", evalOut: encoded(FACTS) }).engine.describeTarget(STEP)).toBeNull();
  });

  it("act after describeTarget for the same page reuses the snapshot", async () => {
    const { engine, calls } = make({ evalOut: encoded(FACTS) });
    await engine.describeTarget(STEP);
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(1);
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
  });

  it("snapshot() between describeTarget and act replaces the cached refs with its own", async () => {
    let n = 0;
    const calls: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "C:\p", session: `t-${Math.random()}`,
      exec: async (args) => {
        calls.push(args);
        if (args.includes("snapshot")) return { code: 0, stdout: `- link "BUY TICKETS" [ref=e${++n}]`, stderr: "" };
        if (args.includes("box")) return { code: 0, stdout: BOX, stderr: "" };
        if (args.includes("eval")) return { code: 0, stdout: encoded(FACTS), stderr: "" };
        if (args.includes("url")) return { code: 0, stdout: "https://x.test/p", stderr: "" };
        if (args.includes("batch")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await engine.describeTarget(STEP);
    await engine.snapshot({ includeScreenshot: false });
    await engine.act([STEP]);
    // act never uses refs older than the latest snapshot
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
    expect(calls.find((c) => c.includes("batch"))?.some((a) => a.includes("@e2"))).toBe(true);
  });

  it("reload() between describeTarget and act forces a fresh snapshot", async () => {
    const { engine, calls } = make({ evalOut: encoded(FACTS) });
    await engine.describeTarget(STEP);
    await engine.reload();
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
  });

  it("a changed URL forces a fresh snapshot", async () => {
    let n = 0;
    const calls: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "C:\\p", session: "t",
      exec: async (args) => {
        calls.push(args);
        if (args.includes("snapshot")) return { code: 0, stdout: '- link "BUY TICKETS" [ref=e2]', stderr: "" };
        if (args.includes("box")) return { code: 0, stdout: BOX, stderr: "" };
        if (args.includes("eval")) return { code: 0, stdout: encoded(FACTS), stderr: "" };
        if (args.includes("url")) return { code: 0, stdout: `https://x.test/p${n++ === 0 ? 1 : 2}`, stderr: "" };
        if (args.includes("batch")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await engine.describeTarget(STEP);
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
  });
});

describe("describeTarget cache safety", () => {
  it("a describeTarget that finishes after the cache was cleared does not refill it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let urlCalls = 0;
    const calls: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "C:\p", session: "t",
      exec: async (args) => {
        calls.push(args);
        if (args.includes("snapshot")) return { code: 0, stdout: '- link "BUY TICKETS" [ref=e2]', stderr: "" };
        if (args.includes("url")) {
          if (urlCalls++ === 0) await gate;
          return { code: 0, stdout: "https://x.test/p", stderr: "" };
        }
        if (args.includes("box")) return { code: 0, stdout: BOX, stderr: "" };
        if (args.includes("eval")) return { code: 0, stdout: encoded(FACTS), stderr: "" };
        if (args.includes("batch")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const pending = engine.describeTarget(STEP);
    await new Promise((r) => setTimeout(r, 0));
    const reloading = engine.reload(); // the runner gave up waiting and moved on
    release();
    await reloading;
    await pending;
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
  });

  it("reuses a snapshot across a slow model turn but not one older than 60 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { engine, calls } = make({ evalOut: encoded(FACTS) });
      await engine.describeTarget(STEP);
      vi.setSystemTime(Date.now() + 30_000);
      await engine.describeTarget(STEP);
      expect(calls.filter((c) => c.includes("snapshot")).length).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await engine.act([STEP]);
      expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pageFacts", () => {
  it("parses the page probe", async () => {
    const facts = { moneyInPlay: true, moneySignals: ["card field cc-number"] };
    const { engine } = make({ evalOut: encoded(facts) });
    expect(await engine.pageFacts()).toEqual(facts);
  });

  it("returns null, never moneyInPlay:false, on any failure", async () => {
    expect(await make({ evalOut: "oops" }).engine.pageFacts()).toBeNull();
    expect(await make({ evalOut: "", evalCode: 1 }).engine.pageFacts()).toBeNull();
    const throwing = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "",
      profileDir: "C:\\p",
      session: "t",
      exec: async () => {
        throw new Error("timeout");
      },
    });
    expect(await throwing.pageFacts()).toBeNull();
  });
});

const SEATS = ['- button "Check Seats" [ref=e10]', '- button "Check Seats" [ref=e11]', '- button "Check Seats" [ref=e12]'].join("\n");
const SEATS_STEP: Step = { action: "click", role: "button", name: "Check Seats", nth: 0 };
const PAGE_OK = encoded({ moneyInPlay: false, moneySignals: [] });

type Reply = { code: number; stdout: string; stderr: string };
function scripted(reply: (args: string[]) => Reply | Promise<Reply>) {
  const calls: string[][] = [];
  const engine = new AgentBrowserEngine({
    allowedOrigin: "*", chromePath: "", profileDir: "C:\\p", session: `s-${Math.random()}`,
    exec: async (args) => {
      calls.push(args);
      return reply(args);
    },
  });
  const cmds = () => calls.map((c) => c.slice(c.indexOf("--headed") + 1).join(" "));
  return { engine, calls, cmds };
}
const isPageProbe = (args: string[]) =>
  args.includes("eval") && Buffer.from(args[args.length - 1], "base64").toString("utf8").includes("moneyInPlay");
function okReply(over: Partial<Record<"snapshot" | "box" | "eval" | "url", Reply>> = {}) {
  return (args: string[]): Reply => {
    const has = (w: string) => args.includes(w);
    if (has("snapshot")) return over.snapshot ?? { code: 0, stdout: SEATS, stderr: "" };
    if (has("box")) return over.box ?? { code: 0, stdout: BOX, stderr: "" };
    if (has("eval")) {
      if (over.eval) return over.eval;
      return { code: 0, stdout: isPageProbe(args) ? PAGE_OK : encoded({ ...FACTS, kind: "script", href: null }), stderr: "" };
    }
    if (has("url")) return over.url ?? { code: 0, stdout: "https://x.test/p", stderr: "" };
    if (has("title")) return { code: 0, stdout: "T", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

describe("probe reasons", () => {
  it("describes the first of several identical buttons for nth 0", async () => {
    const { engine, cmds } = scripted(okReply());
    const res = await engine.probeTarget(SEATS_STEP);
    expect(res.reason).toBeUndefined();
    expect(res.value).toMatchObject({ kind: "script" });
    expect(cmds()).toContain("get box @e10");
  });

  it("says why the target probe gave no result", async () => {
    const reasonOf = async (reply: (a: string[]) => Reply, step: Step = SEATS_STEP) => {
      const r = await scripted(reply).engine.probeTarget(step);
      expect(r.value).toBeNull();
      return { reason: r.reason, detail: r.detail };
    };
    expect(await reasonOf(okReply({ snapshot: { code: 1, stdout: "", stderr: "daemon busy" } }))).toEqual({ reason: "snapshot-failed", detail: "daemon busy" });
    expect(await reasonOf(okReply({ url: { code: 1, stdout: "", stderr: "no page" } }))).toEqual({ reason: "url-failed", detail: "no page" });
    expect(await reasonOf(okReply(), { action: "click", role: "button", name: "Check Seats" })).toEqual({ reason: "not-resolved", detail: 'ambiguous: button "Check Seats"' });
    expect(await reasonOf(okReply({ box: { code: 1, stdout: "", stderr: "stale ref" } }))).toEqual({ reason: "no-box", detail: "stale ref" });
    expect((await reasonOf(okReply({ box: { code: 0, stdout: "garbage", stderr: "" } }))).reason).toBe("no-box");
    expect(await reasonOf(okReply({ eval: { code: 1, stdout: "", stderr: "eval threw" } }))).toEqual({ reason: "eval-failed", detail: "eval threw" });
    expect((await reasonOf(okReply({ eval: { code: 0, stdout: "not json", stderr: "" } }))).reason).toBe("unparsable");
    expect((await reasonOf(okReply({ eval: { code: 0, stdout: encoded({ kind: "bogus" }), stderr: "" } }))).reason).toBe("schema");
    expect((await reasonOf(() => { throw new Error("spawn failed"); })).reason).toBe("exception");
    expect((await reasonOf(okReply(), { action: "navigate", url: "https://x.test" })).reason).toBe("not-dom-step");
  });

  it("says why the page probe gave no result", async () => {
    const reasonOf = async (reply: (a: string[]) => Reply) => (await scripted(reply).engine.probePage()).reason;
    expect(await reasonOf(okReply({ eval: { code: 1, stdout: "", stderr: "x" } }))).toBe("eval-failed");
    expect(await reasonOf(okReply({ eval: { code: 0, stdout: "oops", stderr: "" } }))).toBe("unparsable");
    expect(await reasonOf(okReply({ eval: { code: 0, stdout: encoded({ money: 1 }), stderr: "" } }))).toBe("schema");
    expect(await reasonOf(() => { throw new Error("t"); })).toBe("exception");
  });
});

describe("one browser session takes one command at a time", () => {
  it("never overlaps commands when target and page are probed together", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const base = okReply();
    const { engine } = scripted(async (args) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return base(args);
    });
    const [page, target] = await Promise.all([engine.pageFacts(), engine.describeTarget(SEATS_STEP)]);
    expect(page).not.toBeNull();
    expect(target).not.toBeNull();
    expect(maxInFlight).toBe(1);
  });

  it("keeps commands in the order they were asked for, and a failed one does not block the next", async () => {
    const order: string[] = [];
    const { engine } = scripted(async (args) => {
      const cmd = args[args.indexOf("--headed") + 1];
      if (cmd === "reload") {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("boom");
      }
      order.push(cmd);
      return { code: 0, stdout: "https://x.test/p", stderr: "" };
    });
    const a = engine.reload().catch(() => undefined);
    const b = engine.url();
    const c = engine.pressKey("Enter");
    await Promise.all([a, b, c]);
    expect(order).toEqual(["get", "press"]);
  });
});

describe("describeTarget reuses a fresh snapshot", () => {
  it("resolves the ref from the agent's own snapshot of the same page instead of taking another", async () => {
    const { engine, cmds } = scripted(okReply());
    await engine.snapshot({ includeScreenshot: false });
    const before = cmds().filter((c) => c.startsWith("snapshot")).length;
    expect(await engine.describeTarget({ ...SEATS_STEP, nth: 2 })).not.toBeNull();
    expect(cmds().filter((c) => c.startsWith("snapshot")).length).toBe(before);
    expect(cmds()).toContain("get box @e12");
  });

  it("takes a new snapshot when the page changed, the cache is older than 60 s, or something acted since", async () => {
    let url = "https://x.test/p";
    const base = okReply();
    const { engine, cmds } = scripted((args) => (args.includes("url") ? { code: 0, stdout: url, stderr: "" } : base(args)));
    const snaps = () => cmds().filter((c) => c.startsWith("snapshot")).length;

    await engine.snapshot({ includeScreenshot: false });
    url = "https://x.test/other";
    await engine.describeTarget(SEATS_STEP);
    expect(snaps()).toBe(2);

    await engine.pressKey("Tab");
    await engine.describeTarget(SEATS_STEP);
    expect(snaps()).toBe(3);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await engine.snapshot({ includeScreenshot: false });
      vi.setSystemTime(Date.now() + 61_000);
      await engine.describeTarget(SEATS_STEP);
      expect(snaps()).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("abandoned probes", () => {
  it("stops sending commands once the caller aborts", async () => {
    const controller = new AbortController();
    const base = okReply();
    const { engine, cmds } = scripted((args) => {
      if (args.includes("snapshot")) controller.abort();
      return base(args);
    });
    const res = await engine.probeTarget(SEATS_STEP, { signal: controller.signal });
    expect(res).toMatchObject({ value: null, reason: "aborted" });
    expect(cmds().some((c) => c.startsWith("get box") || c.startsWith("eval"))).toBe(false);
  });

  it("stops when the page was acted on while it ran", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = okReply();
    const { engine, cmds } = scripted(async (args) => {
      if (args.includes("snapshot")) await gate;
      return base(args);
    });
    const pending = engine.probeTarget(SEATS_STEP);
    await new Promise((r) => setTimeout(r, 0));
    const pressing = engine.pressKey("Enter");
    release();
    await pressing;
    expect(await pending).toMatchObject({ value: null, reason: "stale" });
    expect(cmds().some((c) => c.startsWith("get box"))).toBe(false);
  });
});

describe("SAVED_CARD_PATTERN", () => {
  it.each([
    "Pay with Visa ending 4242",
    "Visa •••• 4242",
    "Mastercard **** 1234",
    "Visa ending in 4242",
    "Visa ●●●● 4242",
    "Visa ···· 4242",
    "Visa ∙∙∙∙ 4242",
    "Visa •••• •••• •••• 4242",
    "Amex XXXX-XXXX-XXXX-1005",
    "Mastercard xxxx xxxx xxxx 5100",
    "Discover xx-1234",
    // what the page probe scans after collapsing whitespace and adding img alt text
    " Visa •••• 4242 ",
    "Visa ••••4242",
  ])("matches %s", (s) => {
    expect(SAVED_CARD_PATTERN.test(s)).toBe(true);
  });
  it.each([
    "Get the Visa card today",
    "Visa, Mastercard and Amex accepted",
    "Visa, Mastercard and Amex accepted. Call 1-800-555-1234",
    "Visa x 1234",
  ])("does not match %s", (s) => {
    expect(SAVED_CARD_PATTERN.test(s)).toBe(false);
  });
  it.each(["•", "*", "x"])("does not backtrack on a long unbroken run of %s", (c) => {
    const s = "Visa " + c.repeat(50) + " end";
    const t0 = performance.now();
    const matched = SAVED_CARD_PATTERN.test(s);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(matched).toBe(false);
  });
});
