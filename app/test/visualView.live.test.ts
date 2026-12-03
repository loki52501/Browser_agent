import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";

const FIX = path.resolve(__dirname, "fixtures/visual");

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("visual view (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;
  let server: http.Server;
  let base = "";

  beforeAll(async () => {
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
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-live-"));
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "",
      profileDir,
      session: `visual-live-${Date.now()}`,
    });
    await engine.start();
  }, 60_000);

  afterAll(async () => {
    await engine.stop();
    // Chrome can hold profile files for a moment after it stops (EBUSY on Windows).
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const run = (args: string[]) =>
    (engine as unknown as { run(a: string[]): Promise<{ code: number; stdout: string; stderr: string }> }).run(args);

  /** Runs JS in the page and returns the unwrapped value as a string. */
  async function evalJs(src: string): Promise<string> {
    const res = await run(["eval", "-b", Buffer.from(src, "utf8").toString("base64")]);
    if (res.code !== 0) throw new Error(`eval failed: ${res.stderr || res.stdout}`);
    let v: unknown = JSON.parse(res.stdout.trim());
    if (v && typeof v === "object" && "data" in (v as object)) v = (v as { data: unknown }).data;
    return typeof v === "string" ? v : JSON.stringify(v);
  }

  /** Opens the fixture and opens the 4:45p seat preview. */
  async function openPreview(): Promise<void> {
    await engine.open(`${base}/seat-preview.html`);
    const [o] = await engine.act([{ action: "click", role: "button", name: "Check Seats", nth: 2 }]);
    expect(o).toMatchObject({ ok: true });
  }

  it("the fixture's page text before the panel is longer than the look's text cap", async () => {
    await engine.open(`${base}/seat-preview.html`);
    expect(Number(await evalJs("document.querySelector('main').innerText.length"))).toBeGreaterThan(2500);
  }, 60_000);

  it("lists no pop-up while the preview is closed", async () => {
    await engine.open(`${base}/seat-preview.html`);
    expect((await engine.probeView()).value!.popups).toEqual([]);
  }, 60_000);

  it("finds the open preview with its close button and own scrollbar", async () => {
    await openPreview();
    const v = (await engine.probeView()).value!;
    expect(v.popups).toHaveLength(1);
    expect(v.popups[0]).toMatchObject({ label: "AMC Example 16", scrollable: true, closeName: "Close" });
    expect(v.popups[0].coverage).toBeGreaterThan(0.33);
    expect(v.popups[0].text).toContain("Buy Tickets");
    expect(v.visual.canvasArea).toBeGreaterThan(0);
  }, 60_000);

  it("ignores the advertisement frame", async () => {
    await engine.open(`${base}/seat-preview.html`);
    expect((await engine.probeView()).value!.visual.opaqueFrames).toBe(0);
  }, 60_000);

  it("look after Check Seats shows the preview first, with a screenshot", async () => {
    await openPreview();
    const snap = await engine.snapshot({ screenshot: "auto" });
    expect(snap.elements[0]).toMatchObject({ role: "button", name: "Close", scope: "popup" });
    expect(snap.elements.filter((e) => e.name === "Buy Tickets" && e.scope === "popup")).toHaveLength(3);
    expect(snap.elements.filter((e) => e.name === "Buy Tickets")).toHaveLength(3);
    expect(snap.elements.some((e) => e.name === "Preview" && e.scope === "popup")).toBe(true);
    expect(snap.pageText!.startsWith('Pop-up "AMC Example 16":')).toBe(true);
    expect(snap.pageText).toContain("4:45p");
    expect(snap.screenshotReasons).toEqual(expect.arrayContaining(["popup-open", "drawn-content"]));
    expect(snap.screenshotBase64).toBeDefined();
  }, 60_000);

  it("refs from the merged snapshot click inside the pop-up", async () => {
    await openPreview();
    await engine.snapshot({ screenshot: "never" });
    const [o] = await engine.act([{ action: "click", role: "button", name: "Buy Tickets", nth: 2 }]);
    expect(o.ok).toBe(true);
    expect(await engine.url()).toMatch(/#buy-4-45p$/);
  }, 60_000);

  it("scroll with the preview open moves the preview, not the page", async () => {
    await openPreview();
    await engine.act([{ action: "scroll", direction: "down" }]);
    expect(Number(await evalJs("document.querySelector('.preview-body').scrollTop"))).toBeGreaterThan(0);
    expect(Number(await evalJs("window.scrollY"))).toBe(0);
  }, 60_000);

  it("scroll at a point outside the preview moves the page", async () => {
    await openPreview();
    await engine.act([{ action: "scroll", direction: "down", target: { x: 60, y: 400 } }]);
    expect(Number(await evalJs("window.scrollY"))).toBeGreaterThan(0);
  }, 60_000);

  it("click_at hits a seat drawn on the canvas, and the point probe sees an unreadable canvas in the aside", async () => {
    await openPreview();
    const p = JSON.parse(await evalJs("JSON.stringify(seatPoint('4:45p', 'C4'))")) as { x: number; y: number };
    const facts = (await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "free seat C4")).value!;
    expect(facts).toMatchObject({ region: "aside", label: "" });
    const [o] = await engine.act([{ action: "click_at", x: Math.round(p.x), y: Math.round(p.y), describe: "free seat C4" }]);
    expect(o.ok).toBe(true);
    expect(await evalJs("JSON.stringify(window.__seatClicks)")).toContain("4:45p C4");
  }, 60_000);

  describe("a fixed panel late in a large page, as on fandango.com", () => {
    async function openLarge(): Promise<void> {
      await engine.open(`${base}/seat-preview-large.html`);
      expect(Number(await evalJs("document.body.getElementsByTagName('*').length"))).toBeGreaterThan(4500);
      const [o] = await engine.act([{ action: "click", role: "button", name: "Check Seats", nth: 1 }]);
      expect(o).toMatchObject({ ok: true });
    }

    it("finds the preview with no dialog markup after more than 4,000 elements", async () => {
      await openLarge();
      const v = (await engine.probeView()).value!;
      const preview = v.popups.find((p) => p.label === "AMC Metreon 16");
      expect(preview).toMatchObject({ scrollable: true, closeName: "Close" });
      expect(preview!.text).toContain("4:45p");
      expect(v.popups.some((p) => p.label === "Privacy")).toBe(true);
    }, 60_000);

    it("look lists the preview's controls with a screenshot", async () => {
      await openLarge();
      const snap = await engine.snapshot({ screenshot: "auto" });
      expect(snap.popups?.map((p) => p.label)).toContain("AMC Metreon 16");
      expect(snap.elements.filter((e) => e.name === "Buy Tickets" && e.scope === "popup")).toHaveLength(3);
      expect(snap.elements.some((e) => e.name === "Close" && e.scope === "popup")).toBe(true);
      expect(snap.screenshotReasons).toContain("popup-open");
    }, 60_000);

    it("scroll with no target moves the scrolling preview, not the page, when a banner is open too", async () => {
      await openLarge();
      const [o] = await engine.act([{ action: "scroll", direction: "down" }]);
      expect(o).toMatchObject({ ok: true, detail: "scrolled the pop-up" });
      expect(Number(await evalJs("document.querySelector('.smp__content').scrollTop"))).toBeGreaterThan(0);
      expect(Number(await evalJs("window.scrollY"))).toBe(0);
    }, 60_000);

    it("lists the large preview before the small privacy banner and measures the preview", async () => {
      await openLarge();
      const v = (await engine.probeView()).value!;
      expect(v.popups.map((p) => p.label)).toEqual(["AMC Metreon 16", "Privacy"]);
      expect(v.popups[0].coverage).toBeGreaterThan(v.popups[1].coverage);
      const b = v.popups[0].box;
      expect(v.visual.focusArea).toBe(b.width * b.height);
      // The preview holds the three Buy Tickets links; the banner has only two buttons.
      expect(v.visual.controls).toBeGreaterThan(2);
    }, 60_000);

    it("look lists the preview's elements before the banner's", async () => {
      await openLarge();
      const snap = await engine.snapshot({ screenshot: "never" });
      expect(snap.popups?.map((p) => p.label)).toEqual(["AMC Metreon 16", "Privacy"]);
      expect(snap.elements[0]).toMatchObject({ name: "Close", scope: "popup" });
      expect(snap.pageText!.startsWith('Pop-up "AMC Metreon 16":')).toBe(true);
    }, 60_000);

    it("the point probe does not read a large container's text as the label", async () => {
      await openLarge();
      // Right of the seat map, inside the 1:00p card: no control there, only the card itself.
      const p = JSON.parse(await evalJs("(() => { const c = document.querySelector('.card[data-time=\"1:00p\"]').getBoundingClientRect(); return JSON.stringify({ x: c.right - 40, y: c.top + 250 }); })()")) as { x: number; y: number };
      expect(await evalJs(`(() => { const e = document.elementFromPoint(${Math.round(p.x)}, ${Math.round(p.y)}); return e.className; })()`)).toBe("card");
      const facts = (await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "empty part of the card")).value!;
      expect(facts.label).toBe("");
      expect(facts.matchedName).toBe(false);
    }, 60_000);

    it("the point probe still reads a small plain element's own text", async () => {
      await openLarge();
      const p = JSON.parse(await evalJs("(() => { const s = document.querySelector('.card[data-time=\"1:00p\"] > span').getBoundingClientRect(); return JSON.stringify({ x: s.x + s.width / 2, y: s.y + s.height / 2 }); })()")) as { x: number; y: number };
      const facts = (await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "Preview")).value!;
      expect(facts).toMatchObject({ label: "preview", matchedName: true });
    }, 60_000);
  });

  it("the point probe reads a button's label", async () => {
    await openPreview();
    const p = JSON.parse(await evalJs("(() => { const b = document.querySelector('.card .preview').getBoundingClientRect(); return JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height / 2 }); })()"));
    expect((await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "Preview")).value).toMatchObject({ label: "preview", matchedName: true });
  }, 60_000);
});
