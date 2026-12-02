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

  it("snapshot() between describeTarget and act forces a fresh snapshot", async () => {
    const { engine, calls } = make({ evalOut: encoded(FACTS) });
    await engine.describeTarget(STEP);
    await engine.snapshot();
    const before = calls.filter((c) => c.includes("snapshot")).length;
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(before + 1);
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
    await engine.reload(); // the runner gave up waiting and moved on
    release();
    await pending;
    await engine.act([STEP]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(2);
  });

  it("does not reuse a snapshot older than 5 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { engine, calls } = make({ evalOut: encoded(FACTS) });
      await engine.describeTarget(STEP);
      vi.setSystemTime(Date.now() + 6_000);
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
