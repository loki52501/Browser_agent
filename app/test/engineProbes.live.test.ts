import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import { buildTargetProbe } from "../src/adapters/engine/probes";

const FIX = path.resolve(__dirname, "fixtures/gate");

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("engine probes (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;
  let server: http.Server;
  let base = "";

  beforeAll(async () => {
    // Served over http so links resolve to real http(s) addresses, as on a live site.
    server = http.createServer((req, res) => {
      const name = path.basename(new URL(req.url ?? "/", "http://x").pathname);
      const file = path.join(FIX, name);
      if (name.endsWith(".html") && fs.existsSync(file)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(file));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "probes-live-"));
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "",
      profileDir,
      session: `probes-live-${Date.now()}`,
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const run = (args: string[]) =>
    (engine as unknown as { run(a: string[]): Promise<{ code: number; stdout: string }> }).run(args);

  async function openFixture(name: string) {
    await engine.open(`${base}/${name}`);
  }
  async function kindOf(name: string, role = "button") {
    await openFixture("kinds.html");
    return engine.describeTarget({ action: "click", role, name });
  }
  async function overlayTarget(name: string) {
    await openFixture("overlay.html");
    return engine.describeTarget({ action: "click", role: "button", name });
  }
  async function pageFactsOf(name: string) {
    await openFixture(name);
    const facts = await engine.pageFacts();
    expect(facts).not.toBeNull();
    return facts!;
  }
  function parse(stdout: string): unknown {
    let v: unknown = JSON.parse(stdout.trim());
    while (typeof v === "string") v = JSON.parse(v);
    return v;
  }

  it("classifies targets", async () => {
    expect(await kindOf("BUY TICKETS", "link")).toMatchObject({ kind: "link", href: "/showtimes", region: "main", matchedName: true });
    expect(await kindOf("Go")).toMatchObject({ kind: "get_submit", formMethod: "get" });
    expect(await kindOf("Buy Now")).toMatchObject({ kind: "post_submit", formMethod: "post" });
    expect(await kindOf("Continue")).toMatchObject({ kind: "script" });
    expect(await kindOf("Buy now", "link")).toMatchObject({ region: "ad" });
    expect(await kindOf("Home", "link")).toMatchObject({ region: "header" });
    expect(await kindOf("Hash link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("JS link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Method link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Expand submit")).toMatchObject({ kind: "post_submit" });
  }, 120_000);

  it("treats forms without an explicit GET as script", async () => {
    expect(await kindOf("Place order")).toMatchObject({ kind: "script", formMethod: null, matchedName: true });
    expect(await kindOf("Send message")).toMatchObject({ kind: "script", formMethod: null });
    expect(await kindOf("Close panel")).toMatchObject({ kind: "script" });
    expect(await kindOf("Dialog submit")).toMatchObject({ kind: "script", formMethod: null });
  }, 120_000);

  it("counts only real http(s) links to another page as links", async () => {
    expect(await kindOf("Tab JS link", "link")).toMatchObject({ kind: "script", href: "java\tscript:void(0)" });
    expect(await kindOf("Data link", "link")).toMatchObject({ kind: "script", href: "data:text/html,hi" });
    expect(await kindOf("VB link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Role link")).toMatchObject({ kind: "script", href: "/checkout" });
    expect(await kindOf("Onclick link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Same page link", "link")).toMatchObject({ kind: "script" });
  }, 120_000);

  it("matches the step name on word boundaries", async () => {
    await openFixture("kinds.html");
    const rect = parse((await run(["eval", "JSON.stringify(document.getElementById('google').getBoundingClientRect())"])).stdout) as { x: number; y: number; width: number; height: number };
    const at = async (name: string) => {
      const probe = buildTargetProbe(Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2), name);
      const res = await run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parse(res.stdout) as { matchedName: boolean };
    };
    expect((await at("Go")).matchedName).toBe(false);
    expect((await at("Google")).matchedName).toBe(true);
  }, 60_000);

  it("takes the amount only from the control's own section, keeping the tail", async () => {
    expect(await kindOf("Loose button")).toMatchObject({ containerText: "" });
    await openFixture("amount.html");
    const t = await engine.describeTarget({ action: "click", role: "button", name: "Place order" });
    expect(t).not.toBeNull();
    expect(t!.containerText.length).toBeLessThanOrEqual(2000);
    expect(t!.containerText).toContain("Order total: $1,912.40");
  }, 60_000);

  it("flags an overlay-covered target", async () => {
    expect(await overlayTarget("Place order")).toMatchObject({ matchedName: false });
    await openFixture("overlay-ok.html");
    expect(await engine.describeTarget({ action: "click", role: "button", name: "Book now" })).toMatchObject({ matchedName: false });
  }, 60_000);

  it("reads page money facts", async () => {
    expect((await pageFactsOf("checkout.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("promo-card.html")).moneyInPlay).toBe(false);
    expect((await pageFactsOf("saved-card.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("stripe-frame.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("modal-card.html")).moneyInPlay).toBe(true);
  }, 120_000);

  it("finds saved cards split across elements, shown as logos, or with other masks", async () => {
    expect(await pageFactsOf("saved-card-spans.html")).toMatchObject({ moneyInPlay: true, moneySignals: ["saved card"] });
    expect(await pageFactsOf("saved-card-logo.html")).toMatchObject({ moneyInPlay: true, moneySignals: ["saved card"] });
    expect(await pageFactsOf("saved-card-mask.html")).toMatchObject({ moneyInPlay: true, moneySignals: ["saved card"] });
  }, 120_000);

  it("describes one of 40 identical Check Seats buttons while the page is probed at the same time", async () => {
    await openFixture("showtimes.html");
    const timings: string[] = [];
    for (const nth of [0, 7, 21, 39]) {
      const step = { action: "click" as const, role: "button", name: "Check Seats", nth };
      const started = Date.now();
      const [page, target] = await Promise.all([
        engine.probePage().then((r) => ({ ...r, ms: Date.now() - started })),
        engine.probeTarget(step).then((r) => ({ ...r, ms: Date.now() - started })),
      ]);
      timings.push(
        `nth=${nth} target=${target.value ? "ok" : `${target.reason}: ${target.detail ?? ""}`} ${target.ms}ms page=${page.value ? "ok" : page.reason} ${page.ms}ms`
      );
      expect({ nth, reason: target.reason, detail: target.detail }).toEqual({ nth, reason: undefined, detail: undefined });
      expect(target.value).toMatchObject({ kind: "script", matchedName: true, region: "main" });
      expect(page.value).toMatchObject({ moneyInPlay: false });
    }
    // An agent look just before the click: the probe reuses its refs.
    await engine.snapshot({ includeScreenshot: false });
    const started = Date.now();
    const reused = await engine.probeTarget({ action: "click", role: "button", name: "Check Seats", nth: 3 });
    timings.push(`after look: target=${reused.value ? "ok" : reused.reason} ${Date.now() - started}ms`);
    expect(reused.value).toMatchObject({ kind: "script", matchedName: true });
    console.log(`[showtimes probe timings]\n${timings.join("\n")}`);
  }, 120_000);

  it("clicks the zero-based nth of identical buttons", async () => {
    await openFixture("showtimes.html");
    for (const nth of [0, 5]) {
      const [outcome] = await engine.act([{ action: "click", role: "button", name: "Check Seats", nth }]);
      expect(outcome).toMatchObject({ ok: true });
      expect((await run(["eval", "location.hash"])).stdout.trim().replace(/^"|"$/g, "")).toBe(`#seat-${nth}`);
    }
  }, 60_000);

  it("drops only top-level page chrome", async () => {
    expect((await pageFactsOf("saved-card-nested-header.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("chrome-card.html")).moneyInPlay).toBe(false);
  }, 60_000);
});
