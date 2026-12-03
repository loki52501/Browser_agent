import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";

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

/**
 * Scripted engine that answers by decoded probe source (view probe contains
 * `data-agent-popup`, scroll probe contains `data-agent-scroll`) and by command.
 * Options are added as later tasks need them.
 */
export function makeView(opts: { fullSnapshot?: string; view?: unknown; viewEvalCode?: number } = {}) {
  const calls: string[][] = [];
  const exec = async (args: string[]): Promise<Res> => {
    calls.push(args);
    const has = (w: string) => args.includes(w);
    if (has("eval")) {
      const i = args.indexOf("-b");
      const src = i >= 0 ? Buffer.from(args[i + 1], "base64").toString() : args[args.length - 1];
      if (src.includes("data-agent-popup")) {
        return { code: opts.viewEvalCode ?? 0, stdout: encoded(opts.view ?? NO_POPUP_VIEW), stderr: "" };
      }
      return { code: 0, stdout: '"{}"', stderr: "" };
    }
    if (has("snapshot")) return { code: 0, stdout: opts.fullSnapshot ?? '- button "Check Seats" [ref=e1]', stderr: "" };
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
