import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentBrowserEngine, buildScrollCommand } from "../src/adapters/engine/agentBrowser";

type Res = { code: number; stdout: string; stderr: string };

export const FACTS = {
  kind: "link",
  href: "/showtimes",
  formMethod: null,
  region: "main",
  matchedName: true,
  containerText: "BUY TICKETS",
};

export const encoded = (v: unknown) => JSON.stringify(JSON.stringify(v));

/** 1x1 PNG used wherever a screenshot is written. */
export const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function engineWith(exec: (args: string[]) => Promise<Res>) {
  return new AgentBrowserEngine({
    allowedOrigin: "*",
    chromePath: "",
    profileDir: "C:\\p",
    session: `t-${randomUUID()}`,
    exec,
  });
}

/** Scripted exec answering by command, as in test/engineProbes.test.ts; unique session per engine. */
export function make(opts: { snapshot?: string; box?: string; evalOut?: string; evalCode?: number } = {}) {
  const calls: string[][] = [];
  const exec = async (args: string[]): Promise<Res> => {
    calls.push(args);
    const has = (w: string) => args.includes(w);
    if (has("snapshot")) return { code: 0, stdout: opts.snapshot ?? '- link "BUY TICKETS" [ref=e2]', stderr: "" };
    if (has("box")) return { code: 0, stdout: opts.box ?? "x: 8\ny: 26\nwidth: 100\nheight: 18", stderr: "" };
    if (has("eval")) return { code: opts.evalCode ?? 0, stdout: opts.evalOut ?? "", stderr: "" };
    if (has("url")) return { code: 0, stdout: "https://x.test/p", stderr: "" };
    if (has("batch")) return { code: 0, stdout: "[]", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { engine: engineWith(exec), calls };
}

/** Decodes every `eval -b` payload sent so far. */
export function decodedEvals(calls: string[][]): string[] {
  return calls
    .filter((c) => c.includes("eval") && c.includes("-b"))
    .map((c) => Buffer.from(c[c.indexOf("-b") + 1], "base64").toString());
}

/** A fresh PNG path under the OS temp folder. */
export function tmpPng(): string {
  return path.join(os.tmpdir(), `engine-view-${randomUUID()}.png`);
}

export const NO_POPUP_VIEW = {
  viewport: { width: 1280, height: 800 },
  popups: [],
  visual: { viewportArea: 1024000, focusArea: 1024000, textChars: 900, controls: 12, canvasArea: 0, largeSvgs: 0, opaqueFrames: 0 },
};

export const POPUP_VIEW = {
  viewport: { width: 1280, height: 800 },
  popups: [
    {
      label: "AMC Example 16",
      coverage: 0.7,
      scrollable: true,
      closeName: "Close",
      marker: '[data-agent-popup="t-0"]',
      box: { x: 160, y: 20, width: 960, height: 760 },
      text: "4:45p Buy Tickets",
    },
  ],
  visual: { viewportArea: 1024000, focusArea: 729600, textChars: 900, controls: 12, canvasArea: 0, largeSvgs: 0, opaqueFrames: 0 },
};

/**
 * Scripted engine that answers by decoded probe source (view probe contains
 * `data-agent-popup`, scroll probe contains `data-agent-scroll`) and by command.
 * Options are added as later tasks need them.
 */
export function makeView(
  opts: {
    popup?: boolean;
    fullSnapshot?: string;
    view?: unknown;
    viewEvalCode?: number;
    scrollOut?: unknown;
    scrollEvalCode?: number;
    box?: string;
  } = {},
) {
  const calls: string[][] = [];
  const view = opts.view ?? (opts.popup ? POPUP_VIEW : NO_POPUP_VIEW);
  const fullSnapshot =
    opts.fullSnapshot ??
    (opts.popup ? '- button "Check Seats" [ref=e1]\n- button "Buy Tickets" [ref=e40]' : '- button "Check Seats" [ref=e1]');
  const exec = async (args: string[]): Promise<Res> => {
    calls.push(args);
    const has = (w: string) => args.includes(w);
    if (has("eval")) {
      const i = args.indexOf("-b");
      const src = i >= 0 ? Buffer.from(args[i + 1], "base64").toString() : args[args.length - 1];
      if (src.includes("data-agent-popup")) {
        return { code: opts.viewEvalCode ?? 0, stdout: encoded(view), stderr: "" };
      }
      if (src.includes("data-agent-scroll")) {
        const out = opts.scrollOut ?? { scope: "page", selector: null, amount: 1000 };
        return { code: opts.scrollEvalCode ?? 0, stdout: opts.scrollEvalCode ? "" : encoded(out), stderr: "" };
      }
      return { code: 0, stdout: '"{}"', stderr: "" };
    }
    if (has("box")) return { code: 0, stdout: opts.box ?? "x: 8\ny: 26\nwidth: 100\nheight: 18", stderr: "" };
    if (has("snapshot") && has("-s")) {
      return { code: 0, stdout: '- button "Buy Tickets" [ref=e40]\n- button "Close" [ref=e41]', stderr: "" };
    }
    if (has("snapshot")) return { code: 0, stdout: fullSnapshot, stderr: "" };
    if (has("text")) return { code: 0, stdout: "x".repeat(5000), stderr: "" };
    if (has("title")) return { code: 0, stdout: "Showtimes", stderr: "" };
    if (has("url")) return { code: 0, stdout: "https://x.test/p", stderr: "" };
    if (has("screenshot")) {
      const p = args[args.indexOf("screenshot") + 1];
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, ONE_PX_PNG);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (has("batch")) return { code: 0, stdout: "[]", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { engine: engineWith(exec), calls };
}

describe("probeView", () => {
  it("probeView evaluates the view probe and parses ViewFacts", async () => {
    const facts = { viewport: { width: 1280, height: 800 }, popups: [], visual: { viewportArea: 1024000, focusArea: 1024000, textChars: 900, controls: 12, canvasArea: 0, largeSvgs: 0, opaqueFrames: 0 } };
    const { engine, calls } = make({ evalOut: encoded(facts) });
    expect((await engine.probeView()).value).toEqual(facts);
    const evalArgs = calls.find((c) => c.includes("eval"))!;
    expect(Buffer.from(evalArgs[evalArgs.indexOf("-b") + 1], "base64").toString()).toContain("data-agent-popup");
  });

  it("probeView gives a reason, not facts, on bad output", async () => {
    expect((await make({ evalOut: encoded({ popups: "x" }) }).engine.probeView()).reason).toBe("schema");
    expect((await make({ evalOut: "", evalCode: 1 }).engine.probeView()).reason).toBe("eval-failed");
  });

  it("uses a new marker token on every call", async () => {
    const { engine, calls } = makeView();
    await engine.probeView();
    await engine.probeView();
    const [a, b] = decodedEvals(calls);
    expect(a).not.toEqual(b);
  });
});

describe("snapshot with pop-ups", () => {
  it("snapshots the pop-up before the page and lists its elements first", async () => {
    const { engine, calls } = makeView({ popup: true });
    const snap = await engine.snapshot({ screenshot: "never" });
    const order = calls.map((c) => (c.includes("-s") ? "scoped" : c.includes("snapshot") ? "full" : c.includes("eval") ? "eval" : "")).filter(Boolean);
    expect(order.slice(0, 3)).toEqual(["eval", "scoped", "full"]);
    expect(calls.find((c) => c.includes("-s"))).toContain('[data-agent-popup="t-0"]');
    expect(snap.elements.map((e) => `${e.scope}:${e.name}`)).toEqual(["popup:Close", "popup:Buy Tickets", "behind:Check Seats"]);
    expect(snap.popups).toEqual([{ label: "AMC Example 16", coverage: 0.7, scrollable: true, closeName: "Close" }]);
    expect(snap.pageText!.startsWith('Pop-up "AMC Example 16":\n4:45p Buy Tickets')).toBe(true);
  });

  it("auto mode takes a screenshot for an open pop-up and says why", async () => {
    const snap = await makeView({ popup: true }).engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
    expect(snap.screenshotBase64).toBeDefined();
    expect(snap.screenshotReasons).toEqual(["popup-open"]);
    expect(snap.screenshotSize).toEqual({ width: 1, height: 1 });
    expect(snap.viewport).toEqual({ width: 1280, height: 800 });
  });

  it("auto mode with nothing to see takes no screenshot", async () => {
    const { engine, calls } = makeView({ popup: false });
    const snap = await engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
    expect(calls.some((c) => c.includes("screenshot"))).toBe(false);
    expect(snap.screenshotReasons).toBeUndefined();
  });

  it("auto mode honours a covered last click", async () => {
    const snap = await makeView({ popup: false }).engine.snapshot({ screenshot: "auto", lastClickCovered: true, screenshotPath: tmpPng() });
    expect(snap.screenshotReasons).toEqual(["click-covered"]);
  });

  it("always mode gives the reason asked", async () => {
    const snap = await makeView({ popup: false }).engine.snapshot({ screenshot: "always" });
    expect(snap.screenshotBase64).toBeDefined();
    expect(snap.screenshotReasons).toEqual(["asked"]);
    expect(snap.screenshotSize).toEqual({ width: 1, height: 1 });
  });

  it("never takes a screenshot on a page with a sensitive value, even with a pop-up", async () => {
    const snap = await makeView({ popup: true, fullSnapshot: '- textbox "Card number" [ref=e9]: 4242 4242 4242 4242' }).engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
    expect(snap.hasSensitiveValue).toBe(true);
    expect(snap.screenshotBase64).toBeUndefined();
  });

  it("a failed view probe leaves today's snapshot", async () => {
    const snap = await makeView({ viewEvalCode: 1 }).engine.snapshot({ screenshot: "auto" });
    expect(snap.popups).toBeUndefined();
    expect(snap.elements.every((e) => e.scope === undefined)).toBe(true);
    expect(snap.screenshotBase64).toBeUndefined();
  });

  it("act clicks a pop-up element from the merged snapshot without a new snapshot", async () => {
    const { engine, calls } = makeView({ popup: true });
    await engine.snapshot({ screenshot: "never" });
    const before = calls.filter((c) => c.includes("snapshot")).length;
    await engine.act([{ action: "click", role: "button", name: "Close" }]);
    expect(calls.filter((c) => c.includes("snapshot")).length).toBe(before);
    expect(calls.at(-1)!.join(" ")).toContain("click @e41");
  });
});

describe("scroll inside what the agent sees", () => {
  it("buildScrollCommand", () => {
    const down = { action: "scroll", direction: "down" } as const;
    expect(buildScrollCommand(down, null)).toEqual(["scroll", "down", "1000"]);
    expect(buildScrollCommand(down, { scope: "page", selector: null, amount: 1000 })).toEqual(["scroll", "down", "1000"]);
    expect(buildScrollCommand(down, { scope: "popup", selector: '[data-agent-scroll="k"]', amount: 600 })).toEqual(["scroll", "down", "600", "--selector", '[data-agent-scroll="k"]']);
  });

  it("scroll with no target asks the scroll probe and scrolls the pop-up", async () => {
    const { engine, calls } = makeView({ scrollOut: { scope: "popup", selector: '[data-agent-scroll="k"]', amount: 600 } });
    const [o] = await engine.act([{ action: "scroll", direction: "up" }]);
    expect(o).toMatchObject({ ok: true, detail: "scrolled the pop-up" });
    expect(calls.find((c) => c.includes("batch"))!.join(" ")).toContain("scroll up 600 --selector");
  });

  it("scroll at a point passes the point to the probe", async () => {
    const { engine, calls } = makeView({ scrollOut: { scope: "element", selector: '[data-agent-scroll="k"]', amount: 300 } });
    await engine.act([{ action: "scroll", direction: "down", target: { x: 640, y: 400 } }]);
    const src = decodedEvals(calls).find((s) => s.includes("data-agent-scroll"))!;
    expect(src).toContain("640");
    expect(src).toContain("400");
  });

  it("scroll at an element resolves its ref and box centre first", async () => {
    const { engine, calls } = makeView({ fullSnapshot: '- region "Seat map" [ref=e7]', box: "x: 100\ny: 200\nwidth: 400\nheight: 300", scrollOut: { scope: "element", selector: '[data-agent-scroll="k"]', amount: 240 } });
    const [o] = await engine.act([{ action: "scroll", direction: "down", target: { role: "region", name: "Seat map" } }]);
    expect(calls.some((c) => c.includes("box") && c.includes("@e7"))).toBe(true);
    expect(decodedEvals(calls).find((s) => s.includes("data-agent-scroll"))).toContain("300"); // centre x 300, y 350
    expect(o).toMatchObject({ ok: true, detail: 'scrolled region "Seat map"' });
  });

  it("a failed scroll probe falls back to today's page scroll", async () => {
    const { engine, calls } = makeView({ scrollEvalCode: 1 });
    const [o] = await engine.act([{ action: "scroll", direction: "down" }]);
    expect(o.ok).toBe(true);
    expect(calls.find((c) => c.includes("batch"))!.join(" ")).toContain("scroll down 1000");
  });
});

describe("click_at and the point probe", () => {
  it("click_at clicks the page point with the mouse", async () => {
    const { engine, calls } = makeView({});
    const [o] = await engine.act([{ action: "click_at", x: 412, y: 300, describe: "free seat C4" }]);
    expect(o.ok).toBe(true);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(["batch", "mouse move 412 300", "mouse down left", "mouse up left"]));
    expect(calls.some((c) => c.includes("snapshot"))).toBe(false);
  });

  it("click_at must be alone in an engine act call", async () => {
    const { engine, calls } = makeView({});
    const out = await engine.act([{ action: "click_at", x: 1, y: 1, describe: "x" }, { action: "wait", ms: 200 }]);
    expect(out[0]).toMatchObject({ ok: false, error: "click_at must be the only step in an engine act() call" });
    expect(calls.some((c) => c.includes("batch"))).toBe(false);
  });

  it("probePoint reads the element under the point without a snapshot", async () => {
    const { engine, calls } = make({ evalOut: encoded({ ...FACTS, kind: "script", label: "" }) });
    expect((await engine.probePoint!({ x: 412, y: 300 }, "free seat C4")).value).toMatchObject({ kind: "script", label: "" });
    expect(calls.some((c) => c.includes("snapshot") || c.includes("box"))).toBe(false);
  });

  it("probePoint sends the point and the description to the target probe", async () => {
    const { engine, calls } = make({ evalOut: encoded({ ...FACTS, label: "preview" }) });
    await engine.probePoint!({ x: 412, y: 300 }, "free seat C4");
    const src = decodedEvals(calls)[0];
    expect(src).toContain("X = 412, Y = 300");
    expect(src).toContain('"free seat C4"');
  });
});
